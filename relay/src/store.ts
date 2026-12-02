import { readFileSync, writeFileSync, renameSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { PeerInfo, Role } from "@tether/protocol";

export interface Device {
  deviceId: string;
  role: Role;
  name: string;
  publicKey: string;
  /** sha256 of the device token; the token itself is only known to the device. */
  tokenHash: string;
  pushToken?: string;
  /** Raw Firebase token (Android), for sending through FCM directly. */
  fcmToken?: string;
  createdAt: number;
  lastSeen: number;
}

interface Data {
  devices: Record<string, Device>;
  /** Each pairing links one agent and one app. */
  pairs: { agent: string; app: string; createdAt: number }[];
}

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

/** Devices and pairings, kept in one JSON file. Plenty for a personal relay; swap for a DB to scale. */
export class Store {
  private data: Data = { devices: {}, pairs: [] };
  private file: string;
  private timer?: NodeJS.Timeout;

  constructor(dir: string) {
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    this.file = join(dir, "relay.json");
    if (existsSync(this.file)) this.data = JSON.parse(readFileSync(this.file, "utf8"));
  }

  private save() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.flush(), 200);
  }

  flush() {
    clearTimeout(this.timer);
    writeFileSync(this.file + ".tmp", JSON.stringify(this.data, null, 2));
    renameSync(this.file + ".tmp", this.file);
  }

  register(role: Role, name: string, publicKey: string): { device: Device; token: string } {
    const token = randomBytes(32).toString("base64url");
    const device: Device = {
      deviceId: randomBytes(12).toString("base64url"),
      role,
      name: name.slice(0, 60),
      publicKey,
      tokenHash: sha256(token),
      createdAt: Date.now(),
      lastSeen: Date.now(),
    };
    this.data.devices[device.deviceId] = device;
    this.save();
    return { device, token };
  }

  authenticate(deviceId: string, token: string): Device | undefined {
    const d = this.data.devices[deviceId];
    if (!d) return;
    const a = Buffer.from(d.tokenHash, "hex");
    const b = Buffer.from(sha256(token), "hex");
    if (!timingSafeEqual(a, b)) return;
    d.lastSeen = Date.now();
    this.save();
    return d;
  }

  get(deviceId: string): Device | undefined {
    return this.data.devices[deviceId];
  }

  setPushToken(deviceId: string, token: string, fcmToken?: string) {
    const d = this.data.devices[deviceId];
    if (d) {
      d.pushToken = token;
      d.fcmToken = fcmToken;
      this.save();
    }
  }

  pair(agent: string, app: string) {
    if (!this.arePaired(agent, app)) this.data.pairs.push({ agent, app, createdAt: Date.now() });
    this.save();
  }

  unpair(a: string, b: string) {
    this.data.pairs = this.data.pairs.filter((p) => !((p.agent === a && p.app === b) || (p.agent === b && p.app === a)));
    this.save();
  }

  arePaired(a: string, b: string): boolean {
    return this.data.pairs.some((p) => (p.agent === a && p.app === b) || (p.agent === b && p.app === a));
  }

  peersOf(deviceId: string): Device[] {
    return this.data.pairs
      .filter((p) => p.agent === deviceId || p.app === deviceId)
      .map((p) => this.data.devices[p.agent === deviceId ? p.app : p.agent])
      .filter((d): d is Device => !!d);
  }
}

export const peerInfo = (d: Device, online?: boolean): PeerInfo => ({ deviceId: d.deviceId, publicKey: d.publicKey, name: d.name, role: d.role, online });
