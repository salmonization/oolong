package main

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"strings"
	"time"

	"google.golang.org/grpc"
	"google.golang.org/grpc/credentials/insecure"
	"google.golang.org/grpc/encoding"
)

const (
	xrayStatsMethod    = "/xray.app.stats.command.StatsService/QueryStats"
	singboxStatsMethod = "/v2ray.core.app.stats.command.StatsService/QueryStats"
	userStatsPattern   = "user>>>"
)

// TrafficDelta holds per-user uplink and downlink byte counters.
type TrafficDelta struct {
	Up   int64 `json:"up"`
	Down int64 `json:"down"`
}

// StatEntry represents a single Stat message from QueryStatsResponse.
type StatEntry struct {
	Name  string
	Value int64
}

// rawCodec passes pre-encoded protobuf bytes through gRPC without reflection.
type rawCodec struct{}

func (rawCodec) Marshal(v any) ([]byte, error) {
	b, ok := v.(*[]byte)
	if !ok {
		return nil, fmt.Errorf("rawCodec: unsupported marshal type %T", v)
	}
	return *b, nil
}

func (rawCodec) Unmarshal(data []byte, v any) error {
	b, ok := v.(*[]byte)
	if !ok {
		return fmt.Errorf("rawCodec: unsupported unmarshal type %T", v)
	}
	*b = append((*b)[:0], data...)
	return nil
}

func (rawCodec) Name() string {
	return "proto"
}

var _ encoding.Codec = rawCodec{}

// encodeQueryStatsRequest encodes QueryStatsRequest{1: pattern, 2: reset}.
func encodeQueryStatsRequest(pattern string, reset bool) []byte {
	var buf []byte
	if pattern != "" {
		buf = append(buf, (1<<3)|2)
		buf = binary.AppendUvarint(buf, uint64(len(pattern)))
		buf = append(buf, pattern...)
	}
	if reset {
		buf = append(buf, 2<<3, 1)
	}
	return buf
}

// parseStatsResponse decodes QueryStatsResponse{1: repeated Stat}.
func parseStatsResponse(data []byte) ([]StatEntry, error) {
	var out []StatEntry
	pos := 0
	for pos < len(data) {
		tag, n := binary.Uvarint(data[pos:])
		if n <= 0 {
			return nil, errors.New("stats: malformed response tag")
		}
		pos += n
		fieldNum := tag >> 3
		wireType := tag & 0x7

		if fieldNum == 1 && wireType == 2 {
			msgLen, ln := binary.Uvarint(data[pos:])
			if ln <= 0 {
				return nil, errors.New("stats: malformed stat length")
			}
			pos += ln
			if msgLen > uint64(len(data)-pos) {
				return nil, errors.New("stats: truncated stat message")
			}
			entry, err := parseStatMessage(data[pos : pos+int(msgLen)])
			if err != nil {
				return nil, err
			}
			out = append(out, entry)
			pos += int(msgLen)
			continue
		}

		next, err := skipWireValue(data, pos, wireType)
		if err != nil {
			return nil, err
		}
		pos = next
	}
	return out, nil
}

// parseStatMessage decodes Stat{1: name string, 2: value int64}.
func parseStatMessage(data []byte) (StatEntry, error) {
	var entry StatEntry
	pos := 0
	for pos < len(data) {
		tag, n := binary.Uvarint(data[pos:])
		if n <= 0 {
			return StatEntry{}, errors.New("stats: malformed stat tag")
		}
		pos += n
		fieldNum := tag >> 3
		wireType := tag & 0x7

		switch {
		case fieldNum == 1 && wireType == 2:
			strLen, ln := binary.Uvarint(data[pos:])
			if ln <= 0 {
				return StatEntry{}, errors.New("stats: malformed name length")
			}
			pos += ln
			if strLen > uint64(len(data)-pos) {
				return StatEntry{}, errors.New("stats: truncated name")
			}
			entry.Name = string(data[pos : pos+int(strLen)])
			pos += int(strLen)
		case fieldNum == 2 && wireType == 0:
			val, vn := binary.Uvarint(data[pos:])
			if vn <= 0 {
				return StatEntry{}, errors.New("stats: malformed value varint")
			}
			entry.Value = int64(val)
			pos += vn
		default:
			next, err := skipWireValue(data, pos, wireType)
			if err != nil {
				return StatEntry{}, err
			}
			pos = next
		}
	}
	return entry, nil
}

func skipWireValue(data []byte, pos int, wireType uint64) (int, error) {
	switch wireType {
	case 0: // varint
		_, n := binary.Uvarint(data[pos:])
		if n <= 0 {
			return 0, errors.New("stats: malformed varint")
		}
		return pos + n, nil
	case 1: // 64-bit fixed
		if len(data)-pos < 8 {
			return 0, errors.New("stats: truncated fixed64")
		}
		return pos + 8, nil
	case 2: // length-delimited
		length, n := binary.Uvarint(data[pos:])
		if n <= 0 {
			return 0, errors.New("stats: malformed length-delimited field")
		}
		pos += n
		if length > uint64(len(data)-pos) {
			return 0, errors.New("stats: truncated length-delimited field")
		}
		return pos + int(length), nil
	case 5: // 32-bit fixed
		if len(data)-pos < 4 {
			return 0, errors.New("stats: truncated fixed32")
		}
		return pos + 4, nil
	default:
		return 0, fmt.Errorf("stats: unsupported wire type %d", wireType)
	}
}

// extractUserTraffic converts decoded Stat entries into per-uid traffic deltas.
// Names follow "user>>>{uid}>>>traffic>>>uplink" or "...>>>downlink".
func extractUserTraffic(entries []StatEntry) map[string]TrafficDelta {
	out := make(map[string]TrafficDelta)
	for _, e := range entries {
		if e.Value <= 0 {
			continue
		}
		parts := strings.Split(e.Name, ">>>")
		if len(parts) != 4 || parts[0] != "user" || parts[2] != "traffic" {
			continue
		}
		uid := parts[1]
		if uid == "" {
			continue
		}
		d := out[uid]
		switch parts[3] {
		case "uplink":
			d.Up += e.Value
		case "downlink":
			d.Down += e.Value
		default:
			continue
		}
		out[uid] = d
	}
	return out
}

// StatsClient queries a local xray or sing-box V2Ray StatsService endpoint.
type StatsClient interface {
	QueryUserStats(ctx context.Context, reset bool) (map[string]TrafficDelta, error)
	Ping(ctx context.Context) error
}

// GRPCStatsClient implements StatsClient over gRPC with raw protobuf bytes.
type GRPCStatsClient struct {
	addr   string
	method string
}

// NewGRPCStatsClient creates a stats client for the given address and protocol.
func NewGRPCStatsClient(addr, protocol string) *GRPCStatsClient {
	method := xrayStatsMethod
	if protocol == "tuic" {
		method = singboxStatsMethod
	}
	return &GRPCStatsClient{
		addr:   addr,
		method: method,
	}
}

// QueryUserStats calls StatsService/QueryStats and parses user traffic deltas.
func (c *GRPCStatsClient) QueryUserStats(
	ctx context.Context,
	reset bool,
) (map[string]TrafficDelta, error) {
	entries, err := c.queryRaw(ctx, userStatsPattern, reset)
	if err != nil {
		return nil, err
	}
	return extractUserTraffic(entries), nil
}

// Ping verifies that the stats gRPC endpoint responds without resetting counters.
func (c *GRPCStatsClient) Ping(ctx context.Context) error {
	_, err := c.queryRaw(ctx, userStatsPattern, false)
	return err
}

func (c *GRPCStatsClient) queryRaw(
	ctx context.Context,
	pattern string,
	reset bool,
) ([]StatEntry, error) {
	callCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()

	conn, err := grpc.NewClient(
		c.addr,
		grpc.WithTransportCredentials(insecure.NewCredentials()),
	)
	if err != nil {
		return nil, fmt.Errorf("stats dial %s: %w", c.addr, err)
	}
	defer func() { _ = conn.Close() }()

	req := encodeQueryStatsRequest(pattern, reset)
	var resp []byte
	err = conn.Invoke(
		callCtx,
		c.method,
		&req,
		&resp,
		grpc.ForceCodec(rawCodec{}),
	)
	if err != nil {
		return nil, fmt.Errorf("stats invoke %s: %w", c.method, err)
	}
	return parseStatsResponse(resp)
}
