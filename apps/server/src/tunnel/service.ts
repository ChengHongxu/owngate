import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign as edSign, verify as edVerify, type KeyObject } from 'node:crypto';
import type { DbClient } from '@owngate/db';
import type { Vault } from '@owngate/vault';
import { vaultContext } from '@owngate/vault';
import type {
  Connection,
  ConnectionPresence,
  DeviceInfo,
  DriverInvokeContext,
  DriverInvokeResult,
  PairingTicket,
  RuntimeDriver,
} from '@owngate/core';
import type { ConnectorRegistry, PresenceProvider } from '../registry.js';

export class TunnelError extends Error {
  constructor(readonly code: string, message: string, readonly status = 400) {
    super(message);
  }
}

export interface PairedDeviceView {
  device_id: string;
  connection_id: string;
  key_fingerprint: string;
  cert_fingerprint: string;
  label: string | null;
  device: DeviceInfo | null;
  revoked: boolean;
  paired_at: string;
  revoked_at: string | null;
  last_seen_at: string | null;
  online: boolean;
}

export interface IssuedPairingResponse extends PairingTicket {
  server_fingerprint: string;
  ttl_seconds: number;
  server_url: string;
}

export interface RedeemedDeviceCredential {
  device_id: string;
  connection_id: string;
  key_fingerprint: string;
  cert_fingerprint: string;
  server_fingerprint: string;
  ws_path: string;
  device_cert: {
    version: 1;
    device_id: string;
    connection_id: string;
    key_fingerprint: string;
    server_fingerprint: string;
    issued_at: string;
    signature: string;
  };
}

/** Minimal WebSocket surface matching ws / @fastify/websocket server socket. */
export interface TunnelWebSocket {
  readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  on(event: 'message', listener: (raw: Buffer | string) => void): void;
  on(event: 'close', listener: (code: number, reason: Buffer) => void): void;
  on(event: 'error', listener: (err: Error) => void): void;
}

export interface TunnelHandshakeHeaders {
  'x-og-connection-id'?: string | string[] | undefined;
  'x-og-device-id'?: string | string[] | undefined;
  'x-og-ts'?: string | string[] | undefined;
  'x-og-nonce'?: string | string[] | undefined;
  'x-og-sig'?: string | string[] | undefined;
}

export interface AgentTunnelServiceDeps {
  db: DbClient;
  vault: Vault;
  connections: ReadonlyMap<string, Connection>;
  connectorRegistry: ConnectorRegistry;
  audit: (entry: { action: string; target?: string | undefined; client_id?: string | undefined; detail?: unknown }) => Promise<void> | void;
  defaultServerOrigin?: string | undefined;
  heartbeatIntervalMs?: number | undefined;
  heartbeatTtlMs?: number | undefined;
  invokeTimeoutMs?: number | undefined;
}

interface PendingRpc {
  resolve: (result: DriverInvokeResult) => void;
  timer: ReturnType<typeof setTimeout>;
  cleanupAbort?: (() => void) | undefined;
}

interface ActiveTunnelSession {
  sessionId: string;
  connectionId: string;
  deviceId: string;
  socket: TunnelWebSocket;
  connectedAt: string;
  lastSeenAtMs: number;
  device: DeviceInfo;
  capabilities: Set<string> | null;
  pending: Map<string, PendingRpc>;
}

const WS_OPEN = 1;
const MAX_PAIRING_TTL_SECONDS = 180;
const MIN_PAIRING_TTL_SECONDS = 30;
const CLOCK_SKEW_SECONDS = 60;
const NONCE_TTL_MS = 120_000;
const MAX_NONCE_CACHE = 20_000;
const MAX_WS_MESSAGE_BYTES = 4 * 1024 * 1024;

function firstHeader(value: string | string[] | undefined): string | undefined {
  if (typeof value === 'string') return value.trim();
  if (Array.isArray(value) && typeof value[0] === 'string') return value[0].trim();
  return undefined;
}

function sha256Hex(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

function sanitizeDeviceInfo(raw: unknown): DeviceInfo {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const obj = raw as Record<string, unknown>;
  const str = (key: string, maxLen = 128): string | undefined => {
    const v = obj[key];
    return typeof v === 'string' && v.trim() ? v.trim().slice(0, maxLen) : undefined;
  };
  return {
    ...(str('hostname') ? { hostname: str('hostname')! } : {}),
    ...(str('os', 32) ? { os: str('os', 32)! } : {}),
    ...(str('arch', 32) ? { arch: str('arch', 32)! } : {}),
    ...(str('agent_version', 64) ? { agent_version: str('agent_version', 64)! } : {}),
    ...(str('account_label') ? { account_label: str('account_label')! } : {}),
  };
}

/**
 * Canonical signing payload shared between `owngated` (Go) and `AgentTunnelService` (Node).
 */
export function tunnelHandshakePayload(connectionId: string, deviceId: string, ts: string, nonce: string): string {
  return `agent-tunnel:v1\n${connectionId}\n${deviceId}\n${ts}\n${nonce}`;
}

/**
 * Unified reverse-tunnel & device-pairing service powering `runtime: 'agent-tunnel'`
 * (e.g. `owngated` server daemon and future companion agents).
 */
export class AgentTunnelService {
  private serverPrivateKey: KeyObject | undefined;
  private serverFingerprint = '';
  private sessionEpoch = 0;
  private readonly activeSessions = new Map<string, ActiveTunnelSession>();
  private readonly presenceState = new Map<string, ConnectionPresence>();
  private readonly seenNonces = new Map<string, number>();
  private sweepTimer: ReturnType<typeof setInterval> | undefined;
  private closed = false;

  readonly heartbeatIntervalMs: number;
  readonly heartbeatTtlMs: number;
  readonly invokeTimeoutMs: number;

  constructor(private readonly deps: AgentTunnelServiceDeps) {
    this.heartbeatIntervalMs = deps.heartbeatIntervalMs ?? 20_000;
    this.heartbeatTtlMs = deps.heartbeatTtlMs ?? 60_000;
    this.invokeTimeoutMs = deps.invokeTimeoutMs ?? 30_000;
  }

  async init(): Promise<void> {
    await this.deps.db.rawRun('CREATE TABLE IF NOT EXISTS og_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    await this.deps.db.rawRun(`CREATE TABLE IF NOT EXISTS og_device_pairings (
      pairing_id TEXT PRIMARY KEY,
      connection_id TEXT NOT NULL,
      code_hash TEXT NOT NULL UNIQUE,
      expires_at TEXT NOT NULL,
      consumed_at TEXT,
      created_by TEXT NOT NULL,
      created_at TEXT NOT NULL
    )`);
    await this.deps.db.rawRun(`CREATE TABLE IF NOT EXISTS og_paired_devices (
      device_id TEXT PRIMARY KEY,
      connection_id TEXT NOT NULL,
      public_key_pem TEXT NOT NULL,
      key_fingerprint TEXT NOT NULL,
      cert_fingerprint TEXT NOT NULL,
      label TEXT,
      device_info TEXT,
      revoked INTEGER NOT NULL DEFAULT 0,
      paired_at TEXT NOT NULL,
      revoked_at TEXT,
      last_seen_at TEXT
    )`);
    await this.ensureServerKey();
    const sweepMs = Math.max(500, Math.min(5_000, Math.floor(this.heartbeatTtlMs / 3)));
    this.sweepTimer = setInterval(() => {
      this.sweepExpiredSessions();
    }, sweepMs);
    this.sweepTimer.unref();
  }

  private async ensureServerKey(): Promise<{ privateKey: KeyObject; fingerprint: string }> {
    if (this.serverPrivateKey && this.serverFingerprint) {
      return { privateKey: this.serverPrivateKey, fingerprint: this.serverFingerprint };
    }
    const rows = await this.deps.db.rawQuery(
      "SELECT value FROM og_settings WHERE key='agent_tunnel_ca_key'",
    ) as Array<{ value: string }>;
    if (rows.length > 0 && rows[0]?.value) {
      try {
        const parsed = JSON.parse(rows[0].value) as { ciphertext: string; iv: string; auth_tag: string };
        const pem = this.deps.vault.decrypt(parsed, vaultContext.deviceCredential('server', 'agent_tunnel_ca_key'));
        const privateKey = createPrivateKey(pem);
        const pubDer = createPublicKey(privateKey).export({ type: 'spki', format: 'der' });
        this.serverPrivateKey = privateKey;
        this.serverFingerprint = sha256Hex(pubDer);
        return { privateKey, fingerprint: this.serverFingerprint };
      } catch {
        // Regenerate if unreadable
      }
    }
    const pair = generateKeyPairSync('ed25519');
    const pem = pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const encrypted = this.deps.vault.encrypt(pem, vaultContext.deviceCredential('server', 'agent_tunnel_ca_key'));
    await this.deps.db.rawRun(
      "INSERT OR REPLACE INTO og_settings (key, value) VALUES ('agent_tunnel_ca_key', ?)",
      [JSON.stringify(encrypted)],
    );
    const pubDer = pair.publicKey.export({ type: 'spki', format: 'der' });
    this.serverPrivateKey = pair.privateKey;
    this.serverFingerprint = sha256Hex(pubDer);
    return { privateKey: this.serverPrivateKey, fingerprint: this.serverFingerprint };
  }

  private assertConnection(connectionId: string): Connection {
    const conn = this.deps.connections.get(connectionId);
    if (!conn) throw new TunnelError('CONNECTION_NOT_FOUND', '连接不存在', 404);
    return conn;
  }

  /**
   * Issue a Step-Up short-lived one-time pairing code (TTL <= 180s) for a connection.
   */
  async issuePairingCode(
    connectionId: string,
    adminUserId: string,
    options: { serverOrigin?: string | undefined; ttlSeconds?: number | undefined } = {},
  ): Promise<IssuedPairingResponse> {
    const conn = this.assertConnection(connectionId);
    const manifest = this.deps.connectorRegistry.getManifest(conn.connector_id)?.compiled;
    if (manifest && manifest.transport !== 'agent-tunnel' && manifest.authFlow?.kind !== 'device_pairing') {
      throw new TunnelError('CAPABILITY_UNSUPPORTED', '该连接不支持设备配对流程', 400);
    }

    const { fingerprint } = await this.ensureServerKey();
    const declaredTtl = manifest?.authFlow?.kind === 'device_pairing'
      ? manifest.authFlow.code_ttl_seconds
      : MAX_PAIRING_TTL_SECONDS;
    const requestedTtl = options.ttlSeconds ?? declaredTtl;
    const ttlSeconds = Math.max(MIN_PAIRING_TTL_SECONDS, Math.min(MAX_PAIRING_TTL_SECONDS, Math.floor(requestedTtl)));

    const pairingId = `pair_${randomBytes(12).toString('hex')}`;
    const oneTimeCode = randomBytes(24).toString('base64url');
    const codeHash = sha256Hex(oneTimeCode);
    const now = new Date();
    const expiresAt = new Date(now.getTime() + ttlSeconds * 1000).toISOString();

    await this.deps.db.rawRun(
      `INSERT INTO og_device_pairings (pairing_id, connection_id, code_hash, expires_at, consumed_at, created_by, created_at)
       VALUES (?, ?, ?, ?, NULL, ?, ?)`,
      [pairingId, connectionId, codeHash, expiresAt, adminUserId, now.toISOString()],
    );

    const serverUrl = (options.serverOrigin ?? this.deps.defaultServerOrigin ?? 'http://localhost:3000').replace(/\/$/, '');
    const qrPayload = `owngate-pair://v1?server=${encodeURIComponent(serverUrl)}&connection_id=${encodeURIComponent(connectionId)}&code=${encodeURIComponent(oneTimeCode)}&fp=${encodeURIComponent(fingerprint)}`;

    await this.deps.audit({
      action: 'device.pairing_issued',
      target: connectionId,
      detail: { pairing_id: pairingId, created_by: adminUserId, ttl_seconds: ttlSeconds, expires_at: expiresAt },
    });

    return {
      pairing_id: pairingId,
      connection_id: connectionId,
      one_time_code: oneTimeCode,
      qr_payload: qrPayload,
      expires_at: expiresAt,
      server_fingerprint: fingerprint,
      ttl_seconds: ttlSeconds,
      server_url: serverUrl,
    };
  }

  /**
   * Redeem a one-time pairing code from a remote agent (e.g. `owngated pair`)
   * and bind its Ed25519 public key strictly to a single `connection_id`.
   */
  async redeemPairingCode(input: {
    code: string;
    public_key_pem: string;
    label?: string | undefined;
    device?: unknown;
  }): Promise<RedeemedDeviceCredential> {
    if (typeof input.code !== 'string' || input.code.trim().length < 16 || input.code.length > 256) {
      throw new TunnelError('INVALID_PAIRING_CODE', '配对码无效或格式错误', 400);
    }
    if (typeof input.public_key_pem !== 'string' || input.public_key_pem.length > 4096) {
      throw new TunnelError('INVALID_PARAMS', '缺少有效的 Ed25519 公钥', 400);
    }

    let pubKey: KeyObject;
    let pubDer: Buffer;
    try {
      pubKey = createPublicKey(input.public_key_pem);
      if (pubKey.asymmetricKeyType !== 'ed25519') {
        throw new Error('Only Ed25519 keys are supported');
      }
      pubDer = pubKey.export({ type: 'spki', format: 'der' });
    } catch {
      throw new TunnelError('INVALID_PARAMS', '公钥必须为有效的 Ed25519 SPKI PEM 格式', 400);
    }

    const codeHash = sha256Hex(input.code.trim());
    const nowIso = new Date().toISOString();
    const claimMarker = `${nowIso}:${randomBytes(8).toString('hex')}`;

    // Atomic single-use redemption: only one caller can transition consumed_at from NULL to claimMarker.
    await this.deps.db.rawRun(
      `UPDATE og_device_pairings
       SET consumed_at = ?
       WHERE code_hash = ? AND consumed_at IS NULL AND expires_at > ?`,
      [claimMarker, codeHash, nowIso],
    );
    const claimed = await this.deps.db.rawQuery(
      'SELECT pairing_id, connection_id FROM og_device_pairings WHERE code_hash = ? AND consumed_at = ?',
      [codeHash, claimMarker],
    ) as Array<{ pairing_id: string; connection_id: string }>;

    if (claimed.length === 0) {
      throw new TunnelError('INVALID_PAIRING_CODE', '配对码无效、已过期或已被使用', 401);
    }

    const { pairing_id, connection_id } = claimed[0]!;
    if (!this.deps.connections.has(connection_id)) {
      throw new TunnelError('CONNECTION_NOT_FOUND', '配对目标连接不存在', 404);
    }

    const { privateKey, fingerprint: serverFingerprint } = await this.ensureServerKey();
    const deviceId = `dev_${randomBytes(12).toString('hex')}`;
    const keyFingerprint = sha256Hex(pubDer);
    const canonicalPubPem = pubKey.export({ type: 'spki', format: 'pem' }).toString();
    const deviceInfo = sanitizeDeviceInfo(input.device);
    const label = typeof input.label === 'string' && input.label.trim()
      ? input.label.trim().slice(0, 128)
      : deviceInfo.hostname ?? deviceId;

    const certBody = {
      version: 1 as const,
      device_id: deviceId,
      connection_id,
      key_fingerprint: keyFingerprint,
      server_fingerprint: serverFingerprint,
      issued_at: nowIso,
    };
    const certPayload = JSON.stringify(certBody);
    const certSig = edSign(null, Buffer.from(certPayload, 'utf8'), privateKey).toString('base64');
    const deviceCert = { ...certBody, signature: certSig };
    const certFingerprint = sha256Hex(JSON.stringify(deviceCert));

    await this.deps.db.rawRun(
      `INSERT INTO og_paired_devices
       (device_id, connection_id, public_key_pem, key_fingerprint, cert_fingerprint, label, device_info, revoked, paired_at, revoked_at, last_seen_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, NULL, NULL)`,
      [
        deviceId,
        connection_id,
        canonicalPubPem,
        keyFingerprint,
        certFingerprint,
        label,
        JSON.stringify(deviceInfo),
        nowIso,
      ],
    );

    await this.deps.audit({
      action: 'device.paired',
      target: connection_id,
      detail: {
        pairing_id,
        device_id: deviceId,
        key_fingerprint: keyFingerprint,
        cert_fingerprint: certFingerprint,
        device: deviceInfo,
      },
    });

    return {
      device_id: deviceId,
      connection_id,
      key_fingerprint: keyFingerprint,
      cert_fingerprint: certFingerprint,
      server_fingerprint: serverFingerprint,
      ws_path: '/ws/agent-tunnel',
      device_cert: deviceCert,
    };
  }

  async listDevices(connectionId: string): Promise<{ devices: PairedDeviceView[]; presence: ConnectionPresence }> {
    const conn = this.assertConnection(connectionId);
    const rows = await this.deps.db.rawQuery(
      `SELECT device_id, connection_id, key_fingerprint, cert_fingerprint, label, device_info, revoked, paired_at, revoked_at, last_seen_at
       FROM og_paired_devices
       WHERE connection_id = ?
       ORDER BY paired_at DESC`,
      [connectionId],
    ) as Array<{
      device_id: string;
      connection_id: string;
      key_fingerprint: string;
      cert_fingerprint: string;
      label: string | null;
      device_info: string | null;
      revoked: number;
      paired_at: string;
      revoked_at: string | null;
      last_seen_at: string | null;
    }>;

    const active = this.activeSessions.get(connectionId);
    const devices: PairedDeviceView[] = rows.map((row) => {
      let device: DeviceInfo | null = null;
      if (row.device_info) {
        try { device = JSON.parse(row.device_info) as DeviceInfo; } catch { device = null; }
      }
      const isOnline = Boolean(active && active.deviceId === row.device_id && active.socket.readyState === WS_OPEN);
      return {
        device_id: row.device_id,
        connection_id: row.connection_id,
        key_fingerprint: row.key_fingerprint,
        cert_fingerprint: row.cert_fingerprint,
        label: row.label,
        device: isOnline && active ? active.device : device,
        revoked: row.revoked !== 0,
        paired_at: row.paired_at,
        revoked_at: row.revoked_at,
        last_seen_at: isOnline && active ? new Date(active.lastSeenAtMs).toISOString() : row.last_seen_at,
        online: isOnline,
      };
    });

    return {
      devices,
      presence: this.getPresence(conn),
    };
  }

  /**
   * Revoke a paired device credential and immediately disconnect any active tunnel session.
   */
  async revokeDevice(connectionId: string, deviceId: string, adminUserId: string): Promise<{ ok: true; disconnected: boolean }> {
    this.assertConnection(connectionId);
    const existing = await this.deps.db.rawQuery(
      'SELECT device_id, revoked FROM og_paired_devices WHERE device_id = ? AND connection_id = ?',
      [deviceId, connectionId],
    ) as Array<{ device_id: string; revoked: number }>;
    if (existing.length === 0) {
      throw new TunnelError('NOT_FOUND', '配对设备不存在', 404);
    }

    const now = new Date().toISOString();
    await this.deps.db.rawRun(
      'UPDATE og_paired_devices SET revoked = 1, revoked_at = ? WHERE device_id = ? AND connection_id = ?',
      [now, deviceId, connectionId],
    );

    let disconnected = false;
    const active = this.activeSessions.get(connectionId);
    if (active && active.deviceId === deviceId) {
      disconnected = true;
      this.terminateSession(active, 4003, 'device revoked', '设备凭据已吊销');
    }

    await this.deps.audit({
      action: 'device.revoked',
      target: connectionId,
      detail: { device_id: deviceId, revoked_by: adminUserId, disconnected },
    });

    return { ok: true, disconnected };
  }

  /**
   * Authenticate and attach a reverse WebSocket tunnel from `owngated` (or another agent-tunnel device).
   */
  async handleWebSocket(socket: TunnelWebSocket, headers: TunnelHandshakeHeaders): Promise<void> {
    if (this.closed) {
      socket.close(1001, 'server shutting down');
      return;
    }

    const connectionId = firstHeader(headers['x-og-connection-id']);
    const deviceId = firstHeader(headers['x-og-device-id']);
    const tsRaw = firstHeader(headers['x-og-ts']);
    const nonce = firstHeader(headers['x-og-nonce']);
    const sigB64 = firstHeader(headers['x-og-sig']);

    if (!connectionId || !deviceId || !tsRaw || !nonce || !sigB64 || nonce.length < 8 || nonce.length > 128) {
      socket.close(1008, 'missing tunnel auth headers');
      return;
    }

    const tsSec = Number(tsRaw);
    const nowSec = Math.floor(Date.now() / 1000);
    if (!Number.isFinite(tsSec) || Math.abs(nowSec - tsSec) > CLOCK_SKEW_SECONDS) {
      socket.close(1008, 'stale timestamp');
      return;
    }

    const nonceKey = `${deviceId}:${nonce}`;
    this.pruneNonces();
    if (this.seenNonces.has(nonceKey)) {
      socket.close(1008, 'replay detected');
      return;
    }

    const conn = this.deps.connections.get(connectionId);
    if (!conn) {
      socket.close(1008, 'unknown connection');
      return;
    }

    const rows = await this.deps.db.rawQuery(
      'SELECT device_id, public_key_pem, device_info, revoked FROM og_paired_devices WHERE device_id = ? AND connection_id = ?',
      [deviceId, connectionId],
    ) as Array<{ device_id: string; public_key_pem: string; device_info: string | null; revoked: number }>;

    if (rows.length === 0 || rows[0]!.revoked !== 0) {
      socket.close(4003, 'device revoked or unknown');
      return;
    }

    let verified = false;
    try {
      const pubKey = createPublicKey(rows[0]!.public_key_pem);
      const payload = tunnelHandshakePayload(connectionId, deviceId, tsRaw, nonce);
      const sigBuf = Buffer.from(sigB64, 'base64');
      verified = edVerify(null, Buffer.from(payload, 'utf8'), pubKey, sigBuf);
    } catch {
      verified = false;
    }

    if (!verified) {
      socket.close(1008, 'invalid signature');
      return;
    }

    this.seenNonces.set(nonceKey, Date.now() + NONCE_TTL_MS);

    let storedDevice: DeviceInfo = {};
    if (rows[0]!.device_info) {
      try { storedDevice = JSON.parse(rows[0]!.device_info) as DeviceInfo; } catch { storedDevice = {}; }
    }

    const nowIso = new Date().toISOString();
    const sessionId = `${connectionId}:${++this.sessionEpoch}`;
    const session: ActiveTunnelSession = {
      sessionId,
      connectionId,
      deviceId,
      socket,
      connectedAt: nowIso,
      lastSeenAtMs: Date.now(),
      device: storedDevice,
      capabilities: null,
      pending: new Map(),
    };

    // Monotonic session fence: supersede any older session without allowing its close callback to mark offline.
    const previous = this.activeSessions.get(connectionId);
    const wasOnline = this.presenceState.get(connectionId)?.state === 'online';
    this.activeSessions.set(connectionId, session);
    if (previous && previous.sessionId !== sessionId) {
      this.rejectAllPending(previous, '隧道已重连至新会话');
      try { previous.socket.close(4001, 'superseded'); } catch { /* ignore */ }
    }

    this.presenceState.set(connectionId, {
      connection_id: connectionId,
      mode: this.presenceModeFor(conn),
      state: 'online',
      last_seen_at: nowIso,
      last_probed_at: this.presenceState.get(connectionId)?.last_probed_at ?? null,
      heartbeat_ttl_ms: this.heartbeatTtlMs,
      session_id: sessionId,
      device: session.device,
    });

    await this.deps.db.rawRun(
      'UPDATE og_paired_devices SET last_seen_at = ? WHERE device_id = ?',
      [nowIso, deviceId],
    ).catch(() => undefined);

    if (!wasOnline) {
      await this.deps.audit({
        action: 'tunnel.online',
        target: connectionId,
        detail: { device_id: deviceId, session_id: sessionId, device: session.device },
      });
    }

    try {
      socket.send(JSON.stringify({
        type: 'welcome',
        session_id: sessionId,
        heartbeat_interval_ms: this.heartbeatIntervalMs,
        heartbeat_ttl_ms: this.heartbeatTtlMs,
      }));
    } catch {
      this.terminateSession(session, 1011, 'send failed', '隧道连接中断');
      return;
    }

    socket.on('message', (raw) => {
      const buf = typeof raw === 'string' ? Buffer.from(raw, 'utf8') : raw;
      if (buf.length > MAX_WS_MESSAGE_BYTES) return;
      let msg: Record<string, unknown>;
      try {
        const parsed = JSON.parse(buf.toString('utf8')) as unknown;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
        msg = parsed as Record<string, unknown>;
      } catch {
        return;
      }
      this.handleMessage(session, msg);
    });

    const handleDisconnect = (reason: string) => {
      // Monotonic session fence: stale socket disconnects NEVER clobber a newer active session!
      if (this.activeSessions.get(connectionId)?.sessionId !== sessionId) {
        this.rejectAllPending(session, '隧道已断开');
        return;
      }
      this.activeSessions.delete(connectionId);
      this.rejectAllPending(session, '目标代理已断开连接');
      this.markOffline(conn, session, reason);
    };

    socket.on('close', () => handleDisconnect('隧道已断开'));
    socket.on('error', () => handleDisconnect('隧道传输异常'));
  }

  private handleMessage(session: ActiveTunnelSession, msg: Record<string, unknown>): void {
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    session.lastSeenAtMs = nowMs;

    const currentPresence = this.presenceState.get(session.connectionId);
    if (currentPresence && currentPresence.session_id === session.sessionId) {
      currentPresence.last_seen_at = nowIso;
    }

    if (msg['type'] === 'hello') {
      const device = sanitizeDeviceInfo(msg['device']);
      if (Object.keys(device).length > 0) {
        session.device = { ...session.device, ...device };
        if (currentPresence && currentPresence.session_id === session.sessionId) {
          currentPresence.device = session.device;
        }
        void this.deps.db.rawRun(
          'UPDATE og_paired_devices SET device_info = ?, last_seen_at = ? WHERE device_id = ?',
          [JSON.stringify(session.device), nowIso, session.deviceId],
        ).catch(() => undefined);
      }
      if (Array.isArray(msg['capabilities'])) {
        session.capabilities = new Set(msg['capabilities'].filter((c): c is string => typeof c === 'string'));
      }
      return;
    }

    if (msg['type'] === 'heartbeat') {
      const device = sanitizeDeviceInfo(msg['device']);
      if (Object.keys(device).length > 0) {
        session.device = { ...session.device, ...device };
        if (currentPresence && currentPresence.session_id === session.sessionId) {
          currentPresence.device = session.device;
        }
      }
      if (session.socket.readyState === WS_OPEN) {
        try {
          session.socket.send(JSON.stringify({ type: 'heartbeat_ack', at: nowIso }));
        } catch { /* handled by close/error */ }
      }
      return;
    }

    if (msg['type'] === 'result') {
      const reqId = typeof msg['request_id'] === 'string' ? msg['request_id'] : '';
      if (!reqId) return;
      const pending = session.pending.get(reqId);
      if (!pending) return;
      session.pending.delete(reqId);
      clearTimeout(pending.timer);
      pending.cleanupAbort?.();

      if (msg['ok'] === true) {
        pending.resolve({
          status: 'ok',
          data: msg['data'] ?? {},
          data_time: typeof msg['data_time'] === 'string' ? msg['data_time'] : nowIso,
        });
      } else {
        const rawErr = (msg['error'] && typeof msg['error'] === 'object' && !Array.isArray(msg['error']))
          ? msg['error'] as Record<string, unknown>
          : {};
        pending.resolve({
          status: 'error',
          error: {
            code: typeof rawErr['code'] === 'string' ? rawErr['code'] : 'UPSTREAM_ERROR',
            message: typeof rawErr['message'] === 'string' ? rawErr['message'] : '远程代理执行失败',
            retryable: rawErr['retryable'] === true,
          },
        });
      }
    }
  }

  private terminateSession(session: ActiveTunnelSession, wsCode: number, wsReason: string, presenceReason: string): void {
    const conn = this.deps.connections.get(session.connectionId);
    const isCurrent = this.activeSessions.get(session.connectionId)?.sessionId === session.sessionId;
    if (isCurrent) {
      this.activeSessions.delete(session.connectionId);
    }
    this.rejectAllPending(session, presenceReason);
    try {
      session.socket.close(wsCode, wsReason);
    } catch { /* ignore */ }
    if (isCurrent && conn) {
      this.markOffline(conn, session, presenceReason);
    }
  }

  private markOffline(conn: Connection, session: ActiveTunnelSession, reason: string): void {
    const prev = this.presenceState.get(conn.id);
    const wasOnline = prev?.state === 'online';
    this.presenceState.set(conn.id, {
      connection_id: conn.id,
      mode: this.presenceModeFor(conn),
      state: 'offline',
      last_seen_at: new Date(session.lastSeenAtMs).toISOString(),
      last_probed_at: prev?.last_probed_at ?? null,
      heartbeat_ttl_ms: this.heartbeatTtlMs,
      session_id: session.sessionId,
      device: session.device,
      reason,
    });
    if (wasOnline) {
      void this.deps.audit({
        action: 'tunnel.offline',
        target: conn.id,
        detail: { device_id: session.deviceId, session_id: session.sessionId, reason },
      });
    }
  }

  private rejectAllPending(session: ActiveTunnelSession, reason: string): void {
    for (const [reqId, pending] of session.pending.entries()) {
      session.pending.delete(reqId);
      clearTimeout(pending.timer);
      pending.cleanupAbort?.();
      pending.resolve({
        status: 'error',
        error: { code: 'UPSTREAM_UNAVAILABLE', message: reason, retryable: true },
      });
    }
  }

  private sweepExpiredSessions(): void {
    const now = Date.now();
    for (const session of [...this.activeSessions.values()]) {
      if (now - session.lastSeenAtMs > this.heartbeatTtlMs) {
        this.terminateSession(session, 4002, 'heartbeat timeout', '心跳超时');
      }
    }
    this.pruneNonces();
  }

  private pruneNonces(): void {
    const now = Date.now();
    if (this.seenNonces.size > MAX_NONCE_CACHE) {
      this.seenNonces.clear();
      return;
    }
    for (const [k, exp] of this.seenNonces.entries()) {
      if (exp <= now) this.seenNonces.delete(k);
    }
  }

  private presenceModeFor(conn: Connection): ConnectionPresence['mode'] {
    const manifest = this.deps.connectorRegistry.getManifest(conn.connector_id)?.compiled;
    return manifest?.presenceMode ?? 'push_heartbeat';
  }

  getPresence(connection: Connection): ConnectionPresence {
    const existing = this.presenceState.get(connection.id);
    if (existing) {
      return structuredClone(existing);
    }
    return {
      connection_id: connection.id,
      mode: this.presenceModeFor(connection),
      state: 'offline',
      last_seen_at: null,
      last_probed_at: null,
      heartbeat_ttl_ms: this.heartbeatTtlMs,
      reason: '等待代理连接',
    };
  }

  createPresenceProvider(): PresenceProvider {
    return {
      getPresence: (connection) => this.getPresence(connection),
    };
  }

  createDriver(): RuntimeDriver {
    return {
      id: 'agent-tunnel',
      supportsStreaming: false,
      supportsPresence: true,
      validateEndpoint: () => ({ ok: true, endpoint: { scheme: 'agent-tunnel', address: '/ws/agent-tunnel' } }),
      status: async () => ({ available: true }),
      invoke: (ctx) => this.invokeDriver(ctx),
    };
  }

  private async invokeDriver(ctx: DriverInvokeContext): Promise<DriverInvokeResult> {
    const session = this.activeSessions.get(ctx.connection_id);
    if (!session || session.socket.readyState !== WS_OPEN) {
      return {
        status: 'error',
        error: {
          code: 'UPSTREAM_UNAVAILABLE',
          message: '目标代理当前离线，无法执行能力',
          retryable: true,
        },
      };
    }

    if (Date.now() - session.lastSeenAtMs > this.heartbeatTtlMs) {
      this.terminateSession(session, 4002, 'heartbeat timeout', '心跳超时');
      return {
        status: 'error',
        error: {
          code: 'UPSTREAM_UNAVAILABLE',
          message: '目标代理心跳超时已离线',
          retryable: true,
        },
      };
    }

    const requestId = `rpc_${randomBytes(12).toString('hex')}`;
    const inputObj = (ctx.input && typeof ctx.input === 'object' && !Array.isArray(ctx.input))
      ? ctx.input
      : {};

    return new Promise<DriverInvokeResult>((resolve) => {
      const timer = setTimeout(() => {
        if (session.pending.delete(requestId)) {
          pending.cleanupAbort?.();
          resolve({
            status: 'error',
            error: { code: 'UPSTREAM_TIMEOUT', message: '目标代理执行超时', retryable: true },
          });
        }
      }, this.invokeTimeoutMs);
      timer.unref();

      let cleanupAbort: (() => void) | undefined;
      if (ctx.signal) {
        const onAbort = () => {
          if (session.pending.delete(requestId)) {
            clearTimeout(timer);
            try {
              if (session.socket.readyState === WS_OPEN) {
                session.socket.send(JSON.stringify({ type: 'cancel', request_id: requestId }));
              }
            } catch { /* ignore */ }
            resolve({
              status: 'error',
              error: { code: 'CANCELLED', message: '调用已取消', retryable: false },
            });
          }
        };
        if (ctx.signal.aborted) {
          clearTimeout(timer);
          resolve({ status: 'error', error: { code: 'CANCELLED', message: '调用已取消', retryable: false } });
          return;
        }
        ctx.signal.addEventListener('abort', onAbort, { once: true });
        cleanupAbort = () => ctx.signal?.removeEventListener('abort', onAbort);
      }

      const pending: PendingRpc = { resolve, timer, cleanupAbort };
      session.pending.set(requestId, pending);

      try {
        session.socket.send(JSON.stringify({
          type: 'invoke',
          request_id: requestId,
          capability_id: ctx.capability_id,
          input: inputObj,
        }));
      } catch {
        if (session.pending.delete(requestId)) {
          clearTimeout(timer);
          cleanupAbort?.();
          resolve({
            status: 'error',
            error: { code: 'UPSTREAM_UNAVAILABLE', message: '无法通过反向隧道发送请求', retryable: true },
          });
        }
      }
    });
  }

  async cleanupConnection(connectionId: string): Promise<void> {
    const active = this.activeSessions.get(connectionId);
    if (active) {
      this.terminateSession(active, 4003, 'connection deleted', '连接已删除');
    }
    this.presenceState.delete(connectionId);
    await this.deps.db.rawRun('DELETE FROM og_device_pairings WHERE connection_id = ?', [connectionId]).catch(() => undefined);
    await this.deps.db.rawRun('DELETE FROM og_paired_devices WHERE connection_id = ?', [connectionId]).catch(() => undefined);
  }

  close(): void {
    this.closed = true;
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = undefined;
    }
    for (const session of [...this.activeSessions.values()]) {
      this.activeSessions.delete(session.connectionId);
      this.rejectAllPending(session, '服务正在关闭');
      try { session.socket.close(1001, 'server shutting down'); } catch { /* ignore */ }
    }
  }
}
