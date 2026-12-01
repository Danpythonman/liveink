// Wire protocol (JSON text frames). See PROTOCOL.md.
import type { InkObject, Op } from './model.ts';

export const PROTOCOL_VERSION = 1;
export const MAX_MESSAGE_BYTES = 8 * 1024 * 1024;

export interface PeerInfo { clientId: string; name: string; color: string }
export interface UserInfo { id?: string; name?: string; color?: string }

// client -> server
export interface HelloMsg { type: 'hello'; v: number; room: string; clientId: string; user?: UserInfo }
export interface OpMsg { type: 'op'; opId: number; op: Op }
export interface LiveMsg { type: 'live'; id: string; obj?: InkObject; pts?: number[]; end?: boolean }
export interface PingMsg { type: 'ping' }
export type ClientMsg = HelloMsg | OpMsg | LiveMsg | PingMsg;

// server -> client
export interface WelcomeMsg { type: 'welcome'; seq: number; objects: InkObject[]; acked: number; peers: PeerInfo[] }
export interface SeqOpMsg { type: 'op'; seq: number; from: string; opId: number; op: Op }
export interface RejectMsg { type: 'reject'; opId: number; reason: string }
export interface PeersMsg { type: 'peers'; peers: PeerInfo[] }
export interface RemoteLiveMsg extends LiveMsg { from: string }
export interface ErrorMsg { type: 'error'; reason: string }
export interface PongMsg { type: 'pong' }
export type ServerMsg = WelcomeMsg | SeqOpMsg | RejectMsg | PeersMsg | RemoteLiveMsg | ErrorMsg | PongMsg;

export const ROOM_RE = /^[A-Za-z0-9_-]{1,64}$/;
