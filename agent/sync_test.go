package main

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
)

func int64Ptr(v int64) *int64 { return &v }
func strPtr(v string) *string { return &v }

func TestStateStoreSeqInflightPendingAndReload(t *testing.T) {
	path := filepath.Join(t.TempDir(), "state.json")
	store, err := LoadStateStore(path)
	if err != nil {
		t.Fatalf("LoadStateStore empty: %v", err)
	}

	// Empty state produces no batch.
	batch, err := store.PrepareBatch()
	if err != nil || batch != nil {
		t.Fatalf("expected nil batch on empty state, got (%v, %v)", batch, err)
	}

	// Add pending stats and seal batch #1.
	if err := store.AddPending("node-vless", map[string]TrafficDelta{
		"02001": {Up: 100, Down: 200},
	}); err != nil {
		t.Fatalf("AddPending: %v", err)
	}
	b1, err := store.PrepareBatch()
	if err != nil || b1 == nil {
		t.Fatalf("PrepareBatch #1: %v, %v", b1, err)
	}
	if b1.Seq != 1 || len(b1.Usage) != 1 || b1.Usage[0].Up != 100 || b1.Usage[0].Down != 200 {
		t.Fatalf("unexpected batch #1: %+v", b1)
	}

	// While batch #1 is inflight, new traffic MUST go into pending, NOT inflight.
	if err := store.AddPending("node-vless", map[string]TrafficDelta{
		"02001": {Up: 50, Down: 75},
	}); err != nil {
		t.Fatalf("AddPending while inflight: %v", err)
	}
	b1Retry, err := store.PrepareBatch()
	if err != nil {
		t.Fatalf("PrepareBatch retry: %v", err)
	}
	if b1Retry.Seq != 1 || len(b1Retry.Usage) != 1 ||
		b1Retry.Usage[0].Up != 100 || b1Retry.Usage[0].Down != 200 {
		t.Fatalf("inflight was mutated on retry: %+v", b1Retry)
	}

	// Unacked total includes both inflight (300) and pending (125).
	unacked := store.UnackedUsageByUID()
	if unacked["02001"] != 425 {
		t.Fatalf("unacked[02001] = %d, want 425", unacked["02001"])
	}

	// Simulate process restart: reload state.json from disk.
	reloaded, err := LoadStateStore(path)
	if err != nil {
		t.Fatalf("reload state.json: %v", err)
	}
	b1AfterRestart, err := reloaded.PrepareBatch()
	if err != nil {
		t.Fatalf("PrepareBatch after restart: %v", err)
	}
	if b1AfterRestart.Seq != 1 || b1AfterRestart.Usage[0].Up != 100 {
		t.Fatalf("state lost across restart: %+v", b1AfterRestart)
	}
	if reloaded.UnackedUsageByUID()["02001"] != 425 {
		t.Fatalf("pending lost across restart: %+v", reloaded.UnackedUsageByUID())
	}

	// 409 rebase: dash says last_seq=10 -> renumber inflight to 11 without losing pending.
	rebased, err := reloaded.RebaseSeq(10)
	if err != nil {
		t.Fatalf("RebaseSeq: %v", err)
	}
	if rebased.Seq != 11 || rebased.Usage[0].Up != 100 || rebased.Usage[0].Down != 200 {
		t.Fatalf("unexpected rebased batch: %+v", rebased)
	}

	// Ack seq 11 clears inflight; next PrepareBatch seals pending as seq 12.
	if err := reloaded.Ack(11); err != nil {
		t.Fatalf("Ack(11): %v", err)
	}
	b2, err := reloaded.PrepareBatch()
	if err != nil || b2 == nil {
		t.Fatalf("PrepareBatch #2: %v, %v", b2, err)
	}
	if b2.Seq != 12 || len(b2.Usage) != 1 || b2.Usage[0].Up != 50 || b2.Usage[0].Down != 75 {
		t.Fatalf("unexpected batch #2: %+v", b2)
	}
}

func TestStateStoreAckIgnoresSmallerAckSeq(t *testing.T) {
	path := filepath.Join(t.TempDir(), "state.json")
	store, err := LoadStateStore(path)
	if err != nil {
		t.Fatalf("LoadStateStore: %v", err)
	}
	if err := store.AddPending("node-vless", map[string]TrafficDelta{
		"02001": {Up: 120, Down: 240},
	}); err != nil {
		t.Fatalf("AddPending: %v", err)
	}
	b, err := store.PrepareBatch()
	if err != nil || b == nil {
		t.Fatalf("PrepareBatch: %v, %v", b, err)
	}
	// Advance inflight seq to 5 via RebaseSeq(4) so we can test smaller ack_seq values.
	b, err = store.RebaseSeq(4)
	if err != nil || b.Seq != 5 {
		t.Fatalf("RebaseSeq(4): %+v, %v", b, err)
	}

	// ack_seq < inflight.Seq must NOT clear inflight.
	for _, smaller := range []int64{0, 1, 4} {
		if err := store.Ack(smaller); err != nil {
			t.Fatalf("Ack(%d): %v", smaller, err)
		}
		stillInflight, err := store.PrepareBatch()
		if err != nil || stillInflight == nil || stillInflight.Seq != 5 {
			t.Fatalf(
				"Ack(%d) cleared inflight unexpectedly: %+v, err=%v",
				smaller,
				stillInflight,
				err,
			)
		}
	}

	// Verify state.json on disk still preserves inflight seq 5.
	reloaded, err := LoadStateStore(path)
	if err != nil {
		t.Fatalf("LoadStateStore reload: %v", err)
	}
	persisted, err := reloaded.PrepareBatch()
	if err != nil || persisted == nil || persisted.Seq != 5 {
		t.Fatalf("persisted inflight lost after smaller ack: %+v, err=%v", persisted, err)
	}

	// ack_seq == inflight.Seq clears inflight.
	if err := reloaded.Ack(5); err != nil {
		t.Fatalf("Ack(5): %v", err)
	}
	cleared, err := reloaded.PrepareBatch()
	if err != nil || cleared != nil {
		t.Fatalf("expected nil batch after Ack(5), got %+v, err=%v", cleared, err)
	}
}

func TestFilterActiveUsersLocalQuota(t *testing.T) {
	users := []SyncUser{
		{
			UID:       "unlimited",
			UUID:      "8f1c9a2e-3b4d-4e5f-8a6b-7c8d9e0f1a2b",
			Remaining: nil,
		},
		{
			UID:       "under",
			UUID:      "8f1c9a2e-3b4d-4e5f-8a6b-7c8d9e0f1a2c",
			Remaining: int64Ptr(1000),
		},
		{
			UID:       "exact",
			UUID:      "8f1c9a2e-3b4d-4e5f-8a6b-7c8d9e0f1a2d",
			Remaining: int64Ptr(500),
		},
		{
			UID:       "over",
			UUID:      "8f1c9a2e-3b4d-4e5f-8a6b-7c8d9e0f1a2e",
			Remaining: int64Ptr(500),
		},
	}
	unacked := map[string]int64{
		"unlimited": 999999,
		"under":     999,
		"exact":     500,
		"over":      600,
	}

	got := FilterActiveUsers(users, unacked)
	if len(got) != 2 || got[0].UID != "unlimited" || got[1].UID != "under" {
		t.Fatalf("FilterActiveUsers = %+v, want [unlimited, under]", got)
	}
}

func TestSyncClientStatusCodes(t *testing.T) {
	const secretToken = "super-secret-agent-token"

	t.Run("200", func(t *testing.T) {
		h := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path != "/api/agent/v1/sync" {
				t.Errorf("unexpected path %q", r.URL.Path)
			}
			if r.Header.Get("Authorization") != "Bearer "+secretToken {
				t.Errorf("missing/bad Authorization header")
			}
			_ = json.NewEncoder(w).Encode(SyncResponse{AckSeq: 5, Interval: 120})
		})
		srv := httptest.NewServer(h)
		defer srv.Close()

		c := NewSyncClient(srv.URL, secretToken, srv.Client())
		resp, err := c.Sync(context.Background(), &SyncRequest{})
		if err != nil {
			t.Fatalf("Sync 200 failed: %v", err)
		}
		if resp.AckSeq != 5 || resp.Interval != 120 {
			t.Fatalf("unexpected response: %+v", resp)
		}
	})

	t.Run("401_never_leaks_token", func(t *testing.T) {
		h := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(http.StatusUnauthorized)
		})
		srv := httptest.NewServer(h)
		defer srv.Close()

		c := NewSyncClient(srv.URL, secretToken, srv.Client())
		_, err := c.Sync(context.Background(), &SyncRequest{})
		if !errors.Is(err, errUnauthorized) {
			t.Fatalf("expected errUnauthorized, got %v", err)
		}
		if strings.Contains(err.Error(), secretToken) {
			t.Fatalf("error leaked bearer token: %v", err)
		}
	})

	t.Run("409", func(t *testing.T) {
		h := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(http.StatusConflict)
			_, _ = w.Write([]byte(`{"last_seq":42}`))
		})
		srv := httptest.NewServer(h)
		defer srv.Close()

		c := NewSyncClient(srv.URL, secretToken, srv.Client())
		_, err := c.Sync(context.Background(), &SyncRequest{})
		var ce *ConflictError
		if !errors.As(err, &ce) || ce.LastSeq != 42 {
			t.Fatalf("expected ConflictError(42), got %v", err)
		}
	})

	t.Run("426", func(t *testing.T) {
		h := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(http.StatusUpgradeRequired)
		})
		srv := httptest.NewServer(h)
		defer srv.Close()

		c := NewSyncClient(srv.URL, secretToken, srv.Client())
		_, err := c.Sync(context.Background(), &SyncRequest{})
		if !errors.Is(err, errUpgradeRequired) {
			t.Fatalf("expected errUpgradeRequired, got %v", err)
		}
	})
}
