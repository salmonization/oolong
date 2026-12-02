package main

import (
	"bytes"
	"context"
	"encoding/hex"
	"net"
	"testing"

	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

func TestEncodeQueryStatsRequest(t *testing.T) {
	got := encodeQueryStatsRequest("user>>>", true)
	// field 1 (string "user>>>"): 0x0a 0x07 "user>>>"
	// field 2 (bool true):        0x10 0x01
	want := append([]byte{0x0a, 0x07}, []byte("user>>>")...)
	want = append(want, 0x10, 0x01)
	if !bytes.Equal(got, want) {
		t.Fatalf("encodeQueryStatsRequest = %x, want %x", got, want)
	}

	gotNoReset := encodeQueryStatsRequest("user>>>", false)
	wantNoReset := append([]byte{0x0a, 0x07}, []byte("user>>>")...)
	if !bytes.Equal(gotNoReset, wantNoReset) {
		t.Fatalf("encodeQueryStatsRequest(false) = %x, want %x", gotNoReset, wantNoReset)
	}
}

func TestParseStatsResponseGolden(t *testing.T) {
	// Real QueryStatsResponse wire bytes captured from live Xray 26.11.9
	// and sing-box 1.14.7 (with_quic,with_v2ray_api) after proxying traffic
	// for user "02001".
	cases := []struct {
		name     string
		hexWire  string
		wantUp   int64
		wantDown int64
	}{
		{
			name: "xray_26_11_9",
			hexWire: "0a230a1f757365723e3e3e30323030313e3e3e747261666669633e3e3e" +
				"75706c696e6b106f0a260a21757365723e3e3e30323030313e3e3e7472" +
				"61666669633e3e3e646f776e6c696e6b10f505",
			wantUp:   111,
			wantDown: 757,
		},
		{
			name: "singbox_1_14_7",
			hexWire: "0a230a1f757365723e3e3e30323030313e3e3e747261666669633e3e3e" +
				"75706c696e6b105c0a260a21757365723e3e3e30323030313e3e3e7472" +
				"61666669633e3e3e646f776e6c696e6b10fa05",
			wantUp:   92,
			wantDown: 762,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			raw, err := hex.DecodeString(tc.hexWire)
			if err != nil {
				t.Fatal(err)
			}
			entries, err := parseStatsResponse(raw)
			if err != nil {
				t.Fatalf("parseStatsResponse: %v", err)
			}
			if len(entries) != 2 {
				t.Fatalf("len(entries) = %d, want 2 (%+v)", len(entries), entries)
			}
			traffic := extractUserTraffic(entries)
			d := traffic["02001"]
			if d.Up != tc.wantUp || d.Down != tc.wantDown {
				t.Fatalf(
					"traffic[02001] = %+v, want {Up:%d Down:%d}",
					d, tc.wantUp, tc.wantDown,
				)
			}
		})
	}
}

func TestExtractUserTrafficIgnoresNonUserAndZero(t *testing.T) {
	entries := []StatEntry{
		{Name: "user>>>02001>>>traffic>>>uplink", Value: 1048576},
		{Name: "user>>>02001>>>traffic>>>downlink", Value: 73400320},
		{Name: "user>>>02002>>>traffic>>>uplink", Value: 0},
		{Name: "user>>>02003>>>traffic>>>downlink", Value: -5},
		{Name: "inbound>>>vless-in>>>traffic>>>uplink", Value: 999},
		{Name: "outbound>>>direct>>>traffic>>>downlink", Value: 888},
		{Name: "user>>>>>>traffic>>>uplink", Value: 10},
		{Name: "user>>>02001>>>traffic>>>other", Value: 10},
	}
	got := extractUserTraffic(entries)
	if len(got) != 1 {
		t.Fatalf("len(got) = %d, want 1 (%+v)", len(got), got)
	}
	if got["02001"].Up != 1048576 || got["02001"].Down != 73400320 {
		t.Fatalf("got[02001] = %+v", got["02001"])
	}
}

func TestParseStatsResponseUnknownFieldsAndErrors(t *testing.T) {
	// Include unknown varint (field 3), fixed64 (field 4), fixed32 (field 5),
	// and length-delimited (field 6) fields before a valid Stat entry.
	var wire []byte
	wire = append(wire, 3<<3, 0x2a)                       // varint
	wire = append(wire, (4<<3)|1, 1, 2, 3, 4, 5, 6, 7, 8) // fixed64
	wire = append(wire, (5<<3)|5, 1, 2, 3, 4)             // fixed32
	wire = append(wire, (6<<3)|2, 3, 'f', 'o', 'o')       // bytes
	stat := []byte{0x0a, 0x03, 'a', 'b', 'c', 0x10, 0x05} // Stat{"abc", 5}
	wire = append(wire, 0x0a, byte(len(stat)))
	wire = append(wire, stat...)

	entries, err := parseStatsResponse(wire)
	if err != nil {
		t.Fatalf("parseStatsResponse with unknown fields: %v", err)
	}
	if len(entries) != 1 || entries[0].Name != "abc" || entries[0].Value != 5 {
		t.Fatalf("unexpected entries: %+v", entries)
	}

	// Truncated payloads must error.
	badInputs := [][]byte{
		{0x0a, 0x10, 0x01, 0x02},                // truncated stat message
		{0x0a, 0x05, 0x0a, 0x0a, 'a', 'b', 'c'}, // truncated stat name
		{(4 << 3) | 1, 1, 2, 3},                 // truncated fixed64
		{(5 << 3) | 5, 1, 2},                    // truncated fixed32
		{(7 << 3) | 3},                          // unsupported wire type 3
	}
	for i, bad := range badInputs {
		if _, err := parseStatsResponse(bad); err == nil {
			t.Errorf("case %d: expected error for malformed protobuf %x", i, bad)
		}
	}
}

func TestGRPCStatsClientBothServicePaths(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = ln.Close() }()

	// Captured real xray Stat entry: user>>>02001>>>traffic>>>uplink = 111.
	const respHex = "0a230a1f757365723e3e3e30323030313e3e3e747261666669633e3e3e" +
		"75706c696e6b106f"
	respBytes, err := hex.DecodeString(respHex)
	if err != nil {
		t.Fatal(err)
	}

	var seenMethods []string
	srv := grpc.NewServer(
		grpc.ForceServerCodec(rawCodec{}),
		grpc.UnknownServiceHandler(func(_ any, stream grpc.ServerStream) error {
			method, ok := grpc.MethodFromServerStream(stream)
			if !ok {
				return status.Error(codes.Internal, "missing method")
			}
			var reqBytes []byte
			if err := stream.RecvMsg(&reqBytes); err != nil {
				return err
			}
			seenMethods = append(seenMethods, method)
			out := append([]byte(nil), respBytes...)
			return stream.SendMsg(&out)
		}),
	)
	go func() {
		_ = srv.Serve(ln)
	}()
	defer srv.Stop()

	ctx := context.Background()

	xrayClient := NewGRPCStatsClient(ln.Addr().String(), "vless")
	deltas, err := xrayClient.QueryUserStats(ctx, true)
	if err != nil {
		t.Fatalf("xray QueryUserStats: %v", err)
	}
	if deltas["02001"].Up != 111 {
		t.Fatalf("xray deltas = %+v, want Up=111", deltas)
	}

	sbClient := NewGRPCStatsClient(ln.Addr().String(), "tuic")
	if err := sbClient.Ping(ctx); err != nil {
		t.Fatalf("sing-box Ping: %v", err)
	}

	if len(seenMethods) != 2 ||
		seenMethods[0] != xrayStatsMethod ||
		seenMethods[1] != singboxStatsMethod {
		t.Fatalf("unexpected gRPC methods called: %v", seenMethods)
	}
}
