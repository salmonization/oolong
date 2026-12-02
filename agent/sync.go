package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"time"
)

const (
	defaultSyncInterval = 300
	maxResponseBytes    = 4 << 20 // 4 MiB
)

var (
	errUnauthorized    = errors.New("sync: unauthorized (401)")
	errUpgradeRequired = errors.New("sync: agent version too old (426)")
)

// UsageEntry reports one user's traffic on one node in a sealed batch.
type UsageEntry struct {
	Node string `json:"node"`
	UID  string `json:"uid"`
	Up   int64  `json:"up"`
	Down int64  `json:"down"`
}

// UsageBatch is an idempotent usage report sealed with a monotonic seq.
type UsageBatch struct {
	Seq   int64        `json:"seq"`
	Usage []UsageEntry `json:"usage"`
}

// State is persisted atomically to /var/lib/oolong/state.json.
type State struct {
	Seq      int64                              `json:"seq"`
	Inflight *UsageBatch                        `json:"inflight,omitempty"`
	Pending  map[string]map[string]TrafficDelta `json:"pending,omitempty"`
}

// StateStore manages loading and atomic persistence of state.json.
type StateStore struct {
	path  string
	state State
}

// LoadStateStore loads state.json from path, returning an empty state if absent.
func LoadStateStore(path string) (*StateStore, error) {
	store := &StateStore{path: path}
	data, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return store, nil
		}
		return nil, fmt.Errorf("read state %s: %w", path, err)
	}
	if len(bytes.TrimSpace(data)) == 0 {
		return store, nil
	}
	if err := json.Unmarshal(data, &store.state); err != nil {
		return nil, fmt.Errorf("parse state %s: %w", path, err)
	}
	return store, nil
}

// Save writes state.json atomically via temp file, fsync, and rename.
func (s *StateStore) Save() error {
	data, err := json.MarshalIndent(&s.state, "", "  ")
	if err != nil {
		return fmt.Errorf("marshal state: %w", err)
	}
	data = append(data, '\n')
	return atomicWriteFile(s.path, data, 0o600)
}

// AddPending accumulates traffic deltas for nodeID into pending and persists state.json.
// It never modifies an existing inflight batch.
func (s *StateStore) AddPending(nodeID string, deltas map[string]TrafficDelta) error {
	if len(deltas) == 0 {
		return nil
	}
	changed := false
	for uid, d := range deltas {
		if d.Up <= 0 && d.Down <= 0 {
			continue
		}
		if s.state.Pending == nil {
			s.state.Pending = make(map[string]map[string]TrafficDelta)
		}
		if s.state.Pending[nodeID] == nil {
			s.state.Pending[nodeID] = make(map[string]TrafficDelta)
		}
		cur := s.state.Pending[nodeID][uid]
		if d.Up > 0 {
			cur.Up += d.Up
		}
		if d.Down > 0 {
			cur.Down += d.Down
		}
		s.state.Pending[nodeID][uid] = cur
		changed = true
	}
	if !changed {
		return nil
	}
	return s.Save()
}

// PrepareBatch returns the current inflight batch if present, or seals pending
// into a new batch (incrementing seq) and writes state.json before returning.
// Returns nil if neither inflight nor pending has usage.
func (s *StateStore) PrepareBatch() (*UsageBatch, error) {
	if s.state.Inflight != nil {
		return cloneBatch(s.state.Inflight), nil
	}
	usage := flattenPending(s.state.Pending)
	if len(usage) == 0 {
		return nil, nil
	}
	s.state.Seq++
	s.state.Inflight = &UsageBatch{
		Seq:   s.state.Seq,
		Usage: usage,
	}
	s.state.Pending = nil
	if err := s.Save(); err != nil {
		return nil, err
	}
	return cloneBatch(s.state.Inflight), nil
}

// Ack clears the inflight batch if ackSeq >= inflight.Seq and persists state.json.
func (s *StateStore) Ack(ackSeq int64) error {
	if s.state.Inflight == nil || ackSeq < s.state.Inflight.Seq {
		return nil
	}
	s.state.Inflight = nil
	return s.Save()
}

// RebaseSeq handles a 409 response from dash by setting seq to lastSeq + 1
// and renumbering the inflight batch, persisting state.json before returning it.
func (s *StateStore) RebaseSeq(lastSeq int64) (*UsageBatch, error) {
	if lastSeq < 0 {
		return nil, fmt.Errorf("sync: invalid last_seq %d in 409 response", lastSeq)
	}
	if s.state.Inflight == nil {
		if lastSeq > s.state.Seq {
			s.state.Seq = lastSeq
			if err := s.Save(); err != nil {
				return nil, err
			}
		}
		return nil, nil
	}
	s.state.Seq = lastSeq + 1
	s.state.Inflight.Seq = s.state.Seq
	if err := s.Save(); err != nil {
		return nil, err
	}
	return cloneBatch(s.state.Inflight), nil
}

// UnackedUsageByUID returns total (up + down) bytes in inflight + pending per user.
func (s *StateStore) UnackedUsageByUID() map[string]int64 {
	totals := make(map[string]int64)
	if s.state.Inflight != nil {
		for _, u := range s.state.Inflight.Usage {
			totals[u.UID] += u.Up + u.Down
		}
	}
	for _, users := range s.state.Pending {
		for uid, d := range users {
			totals[uid] += d.Up + d.Down
		}
	}
	return totals
}

func flattenPending(pending map[string]map[string]TrafficDelta) []UsageEntry {
	if len(pending) == 0 {
		return nil
	}
	nodes := make([]string, 0, len(pending))
	for node := range pending {
		nodes = append(nodes, node)
	}
	sort.Strings(nodes)

	var entries []UsageEntry
	for _, node := range nodes {
		users := pending[node]
		uids := make([]string, 0, len(users))
		for uid := range users {
			uids = append(uids, uid)
		}
		sort.Strings(uids)
		for _, uid := range uids {
			d := users[uid]
			if d.Up <= 0 && d.Down <= 0 {
				continue
			}
			entries = append(entries, UsageEntry{
				Node: node,
				UID:  uid,
				Up:   d.Up,
				Down: d.Down,
			})
		}
	}
	return entries
}

func cloneBatch(b *UsageBatch) *UsageBatch {
	if b == nil {
		return nil
	}
	cp := &UsageBatch{
		Seq:   b.Seq,
		Usage: make([]UsageEntry, len(b.Usage)),
	}
	copy(cp.Usage, b.Usage)
	return cp
}

// FilterActiveUsers enforces local quotas: drops users whose remaining - unacked <= 0.
func FilterActiveUsers(users []SyncUser, unacked map[string]int64) []SyncUser {
	active := make([]SyncUser, 0, len(users))
	for _, u := range users {
		if u.Remaining != nil && (*u.Remaining-unacked[u.UID]) <= 0 {
			continue
		}
		active = append(active, u)
	}
	return active
}

// LastSync caches the nodes and users from the latest successful dash sync
// so the agent can start subprocesses on boot even if dash is unreachable.
type LastSync struct {
	Nodes []SyncNode `json:"nodes"`
	Users []SyncUser `json:"users"`
}

// LoadLastSync reads last-sync.json from path, returning (nil, nil) if absent.
func LoadLastSync(path string) (*LastSync, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, nil
		}
		return nil, fmt.Errorf("read last-sync %s: %w", path, err)
	}
	if len(bytes.TrimSpace(data)) == 0 {
		return nil, nil
	}
	var out LastSync
	if err := json.Unmarshal(data, &out); err != nil {
		return nil, fmt.Errorf("parse last-sync %s: %w", path, err)
	}
	return &out, nil
}

// SaveLastSync atomically writes last-sync.json with mode 0600.
func SaveLastSync(path string, ls *LastSync) error {
	data, err := json.MarshalIndent(ls, "", "  ")
	if err != nil {
		return fmt.Errorf("marshal last-sync: %w", err)
	}
	data = append(data, '\n')
	return atomicWriteFile(path, data, 0o600)
}

// Versions reports installed binary versions in sync requests.
type Versions struct {
	Agent   string `json:"agent"`
	Xray    string `json:"xray,omitempty"`
	Singbox string `json:"singbox,omitempty"`
}

// NodeReport reports one local node's identity, public credential, and apply status.
type NodeReport struct {
	ID              string  `json:"id"`
	Protocol        string  `json:"protocol"`
	PublicKey       string  `json:"public_key,omitempty"`
	CertSHA256      string  `json:"cert_sha256,omitempty"`
	AppliedRevision *int    `json:"applied_revision"`
	Error           *string `json:"error"`
}

// SyncRequest is the body of POST /api/agent/v1/sync.
type SyncRequest struct {
	Versions Versions     `json:"versions"`
	Batch    *UsageBatch  `json:"batch,omitempty"`
	Nodes    []NodeReport `json:"nodes"`
}

// VLESSNodeConfig holds dash-managed VLESS+REALITY settings for a node.
type VLESSNodeConfig struct {
	Listen              *string  `json:"listen"`
	ServerNames         []string `json:"server_names"`
	Dest                string   `json:"dest"`
	Xver                int      `json:"xver"`
	ShortIDs            []string `json:"short_ids"`
	AcceptProxyProtocol bool     `json:"accept_proxy_protocol"`
}

// TUICNodeConfig holds dash-managed TUIC settings for a node.
type TUICNodeConfig struct {
	Listen            *string `json:"listen"`
	ServerName        string  `json:"server_name"`
	CongestionControl string  `json:"congestion_control"`
}

// SyncNode is one node entry returned by dash in a sync response.
type SyncNode struct {
	ID       string           `json:"id"`
	Status   string           `json:"status"`
	Revision int              `json:"revision"`
	Port     int              `json:"port"`
	VLESS    *VLESSNodeConfig `json:"vless,omitempty"`
	TUIC     *TUICNodeConfig  `json:"tuic,omitempty"`
}

// SyncUser is one allowed proxy user returned by dash.
type SyncUser struct {
	UID       string `json:"uid"`
	UUID      string `json:"uuid"`
	Remaining *int64 `json:"remaining"`
}

// SyncResponse is the 200 OK body of POST /api/agent/v1/sync.
type SyncResponse struct {
	AckSeq   int64      `json:"ack_seq"`
	Interval int        `json:"interval"`
	Nodes    []SyncNode `json:"nodes"`
	Users    []SyncUser `json:"users"`
	Errors   []string   `json:"errors,omitempty"`
}

type conflictResponse struct {
	LastSeq int64  `json:"last_seq"`
	Error   string `json:"error,omitempty"`
}

// ConflictError indicates dash returned 409 because the batch seq was < last_seq.
type ConflictError struct {
	LastSeq int64
}

func (e *ConflictError) Error() string {
	return fmt.Sprintf("sync: stale seq (409), dash last_seq=%d", e.LastSeq)
}

// SyncClient talks to dash's POST /api/agent/v1/sync endpoint.
type SyncClient struct {
	endpoint   string
	token      string
	httpClient *http.Client
}

// NewSyncClient creates a SyncClient targeting dashURL with the given bearer token.
func NewSyncClient(dashURL, token string, httpClient *http.Client) *SyncClient {
	if httpClient == nil {
		httpClient = &http.Client{Timeout: 30 * time.Second}
	}
	return &SyncClient{
		endpoint:   dashURL + "/api/agent/v1/sync",
		token:      token,
		httpClient: httpClient,
	}
}

// Sync sends one sync request to dash. It never logs or includes the bearer token in errors.
func (c *SyncClient) Sync(ctx context.Context, req *SyncRequest) (*SyncResponse, error) {
	body, err := json.Marshal(req)
	if err != nil {
		return nil, fmt.Errorf("sync: marshal request: %w", err)
	}

	httpReq, err := http.NewRequestWithContext(
		ctx,
		http.MethodPost,
		c.endpoint,
		bytes.NewReader(body),
	)
	if err != nil {
		return nil, fmt.Errorf("sync: build request: %w", err)
	}
	httpReq.Header.Set("Authorization", "Bearer "+c.token)
	httpReq.Header.Set("Content-Type", "application/json")

	resp, err := c.httpClient.Do(httpReq)
	if err != nil {
		return nil, fmt.Errorf("sync: post: %w", err)
	}
	defer func() { _ = resp.Body.Close() }()

	respBody, err := io.ReadAll(io.LimitReader(resp.Body, maxResponseBytes))
	if err != nil {
		return nil, fmt.Errorf("sync: read response: %w", err)
	}

	switch resp.StatusCode {
	case http.StatusOK:
		var out SyncResponse
		if err := json.Unmarshal(respBody, &out); err != nil {
			return nil, fmt.Errorf("sync: decode 200 response: %w", err)
		}
		return &out, nil
	case http.StatusUnauthorized:
		return nil, errUnauthorized
	case http.StatusUpgradeRequired:
		return nil, errUpgradeRequired
	case http.StatusConflict:
		var conflict conflictResponse
		if err := json.Unmarshal(respBody, &conflict); err != nil {
			return nil, fmt.Errorf("sync: decode 409 response: %w", err)
		}
		return nil, &ConflictError{LastSeq: conflict.LastSeq}
	default:
		snippet := string(bytes.TrimSpace(respBody))
		if len(snippet) > 200 {
			snippet = snippet[:200]
		}
		return nil, fmt.Errorf("sync: unexpected status %d: %s", resp.StatusCode, snippet)
	}
}

// atomicWriteFile writes data to path atomically via a temporary file in the same directory.
func atomicWriteFile(path string, data []byte, perm os.FileMode) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return fmt.Errorf("mkdir %s: %w", dir, err)
	}
	tmp, err := os.CreateTemp(dir, filepath.Base(path)+".tmp-*")
	if err != nil {
		return fmt.Errorf("create temp for %s: %w", path, err)
	}
	tmpPath := tmp.Name()
	ok := false
	defer func() {
		if !ok {
			_ = os.Remove(tmpPath)
		}
	}()

	if err := tmp.Chmod(perm); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("chmod temp for %s: %w", path, err)
	}
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("write temp for %s: %w", path, err)
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("sync temp for %s: %w", path, err)
	}
	if err := tmp.Close(); err != nil {
		return fmt.Errorf("close temp for %s: %w", path, err)
	}
	if err := os.Rename(tmpPath, path); err != nil {
		return fmt.Errorf("rename %s -> %s: %w", tmpPath, path, err)
	}
	ok = true
	return nil
}
