-- Bench data (PLAN.md B). Every run starts from this state, so the file
-- first empties the tables; it never touches d1_migrations.
-- All tokens, keys and ids here are test values.

DELETE FROM audit_log;
DELETE FROM usage_daily;
DELETE FROM sessions;
DELETE FROM email_tokens;
DELETE FROM invites;
DELETE FROM proxy_users;
DELETE FROM nodes;
DELETE FROM agents;
DELETE FROM users;
DELETE FROM settings;

-- Users 02001-02100. Ids keep chatroom's leading zero so that an
-- implementation that turns uids into numbers fails.
INSERT INTO users (id, username, role, disabled, created_at)
WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 100)
SELECT printf('02%03d', i), printf('bench%03d', i), 'user', 0,
       CAST(strftime('%s', 'now') AS INTEGER) * 1000
FROM n;

-- Everyone but 02006 has a proxy account: 100 GiB, nothing used this month.
INSERT INTO proxy_users (user_id, uuid, sub_token, quota_bytes, period,
                         up_bytes, down_bytes, blocked, created_at)
WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 100)
SELECT printf('02%03d', i), printf('00000000-0000-4000-8000-%012d', i),
       printf('benchsub%040d', i), 107374182400, strftime('%Y-%m', 'now'),
       0, 0, 0, CAST(strftime('%s', 'now') AS INTEGER) * 1000
FROM n WHERE i <> 6;

-- 02001: operator, unlimited quota, some usage this month.
UPDATE users SET role = 'operator' WHERE id = '02001';
UPDATE proxy_users SET quota_bytes = NULL, up_bytes = 1, down_bytes = 2
  WHERE user_id = '02001';
-- 02002: account disabled.
UPDATE users SET disabled = 1 WHERE id = '02002';
-- 02003: proxy blocked by the operator.
UPDATE proxy_users SET blocked = 1 WHERE user_id = '02003';
-- 02004: over quota this month.
UPDATE proxy_users SET quota_bytes = 1000, up_bytes = 600, down_bytes = 500
  WHERE user_id = '02004';
-- 02005: over quota, but in an old month, so it starts again at zero.
UPDATE proxy_users SET quota_bytes = 1000, period = '2000-01',
                       up_bytes = 900, down_bytes = 900
  WHERE user_id = '02005';
-- 02010 and 02011: small quotas that the sync tests use up.
UPDATE proxy_users SET quota_bytes = 1000 WHERE user_id IN ('02010', '02011');
-- 02012: known numbers for the Subscription-Userinfo header.
UPDATE proxy_users SET quota_bytes = 1000000, up_bytes = 123, down_bytes = 456
  WHERE user_id = '02012';

-- Agents bench-a1 to bench-a5. The token of bench-aN is
-- 'bench-agent-token-N'; the table holds its sha256.
INSERT INTO agents (id, name, token_hash, last_seq, created_at) VALUES
  ('bench-a1', 'bench 1', '944e8fb71f0a2a7b08d36fb6fd97bb3e08450bc7c4f9fef50ffb0aaa72b49c16', 0, 0),
  ('bench-a2', 'bench 2', 'ed7fa5a5e6fa423839dc8d8375e7b291fa11905d8f97c1f75f5928fefa3ea818', 0, 0),
  ('bench-a3', 'bench 3', '9e73999fe14eab10bac27f8ddcb8883b089f518563d01541fc7793ee22f5beca', 0, 0),
  ('bench-a4', 'bench 4', '9f0db705522aa6f5911933bbad2d834a9ad26eeeaebc9b1d68e5f6803e52ba81', 0, 0),
  ('bench-a5', 'bench 5', '7067bd8cbdcdeefa77e6216ee388c2c2513b948014b081d502215296f2557e8a', 0, 0);

-- Two nodes per agent:
--   a1: on, on (a1-tuic holds an old month of traffic)
--   a2: test, off (a2-tuic lacks server_name, so it can only be off)
--   a3: on without public_key, on without address
--   a4: on with a label that tries to inject YAML, on with an IPv6 address
--   a5: on, on
INSERT INTO nodes (id, agent_id, protocol, label, status, address, port,
                   settings, sort, revision, public_key, cert_sha256,
                   period, up_bytes, down_bytes, updated_at) VALUES
  ('a1-vless', 'bench-a1', 'vless', 'A1 VLESS', 'on', '203.0.113.1', 443,
   '{"listen":null,"server_names":["www.example.com","example.com"],"dest":"127.0.0.1:8443","xver":1,"short_ids":["6ba85179e30d4fc2","a1"],"accept_proxy_protocol":false}',
   1, 3, '0o73HfYmUvBHBJMlrBB-YcSRJvm7HF7onMsmC43Jp18', NULL, NULL, 0, 0, 0),
  ('a1-tuic', 'bench-a1', 'tuic', 'A1 TUIC', 'on', '203.0.113.1', 8443,
   '{"listen":null,"server_name":"tuic1.example.com","congestion_control":"bbr"}',
   2, 2, NULL, 'ca1f6647c54fd536b842bcfe43c5ebfe97be06f176e58af2808b9ac19899969a',
   '2000-01', 5000, 5000, 0),
  ('a2-vless', 'bench-a2', 'vless', 'A2 test VLESS', 'test', '203.0.113.2', 443,
   '{"listen":"127.0.0.1:10443","server_names":["test.example.com"],"dest":"127.0.0.1:8443","xver":0,"short_ids":["b2"],"accept_proxy_protocol":true}',
   3, 1, 'DzNrXcoF1ihYgO4SNuGNTPtpsazhfZLIMuGDJxw6fDE', NULL, NULL, 0, 0, 0),
  ('a2-tuic', 'bench-a2', 'tuic', 'A2 off TUIC', 'off', '203.0.113.2', 443,
   '{"listen":null,"server_name":"","congestion_control":"cubic"}',
   4, 1, NULL, 'd64d0e70bdd57f04c9e4459df420c5e510119fb3feb4c3686cfc7683fa7c9241',
   NULL, 0, 0, 0),
  ('a3-vless', 'bench-a3', 'vless', 'A3 no public key', 'on', '203.0.113.3', 443,
   '{"listen":null,"server_names":["a3.example.com"],"dest":"127.0.0.1:8443","xver":0,"short_ids":["c3"],"accept_proxy_protocol":false}',
   5, 1, NULL, NULL, NULL, 0, 0, 0),
  ('a3-tuic', 'bench-a3', 'tuic', 'A3 no address', 'on', NULL, 443,
   '{"listen":null,"server_name":"tuic3.example.com","congestion_control":"bbr"}',
   6, 1, NULL, 'eb43e85c107e176ac613abbeffbace5d74d6077ed4d6b5ee50d793c738c25b3d',
   NULL, 0, 0, 0),
  ('a4-vless', 'bench-a4', 'vless', 'A4 "q" ' || char(10) || 'injected-key: pwned', 'on',
   '203.0.113.4', 443,
   '{"listen":null,"server_names":["a4.example.com"],"dest":"127.0.0.1:8443","xver":0,"short_ids":["d4"],"accept_proxy_protocol":false}',
   7, 1, 'k3caPQqjrGmb0sopUVyFclR7WcKTCgH6N94tb2weuEA', NULL, NULL, 0, 0, 0),
  ('a4-tuic', 'bench-a4', 'tuic', 'A4 IPv6 TUIC ✓', 'on', '2001:db8::4', 443,
   '{"listen":null,"server_name":"tuic4.example.com","congestion_control":"new_reno"}',
   8, 1, NULL, '22fefbb4de77ce9aeab624e6f1c6f6665993ac8ebbd465a0107e5c58976fb6b1',
   NULL, 0, 0, 0),
  ('a5-vless', 'bench-a5', 'vless', 'A5 VLESS', 'on', '203.0.113.5', 443,
   '{"listen":null,"server_names":["a5.example.com"],"dest":"127.0.0.1:8443","xver":0,"short_ids":["e5"],"accept_proxy_protocol":false}',
   9, 1, '23f4f2VwPl5CCcO_SuH-3yRoeof0R4TCRJQthzoXpOs', NULL, NULL, 0, 0, 0),
  ('a5-tuic', 'bench-a5', 'tuic', 'A5 TUIC', 'on', '203.0.113.5', 443,
   '{"listen":null,"server_name":"tuic5.example.com","congestion_control":"bbr"}',
   10, 1, NULL, 'e9dd97ef05227fd61f34d070c500244017ccc0050229124c64e9db60897af504',
   NULL, 0, 0, 0);
