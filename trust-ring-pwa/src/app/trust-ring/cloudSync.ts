import { supabase } from '@/shared/track'

import type { DeviceOS, DeviceType } from './types'

export interface CloudDeviceRow {
  id: string
  user_id?: string
  device_key: string
  name: string
  device_type: DeviceType
  os: DeviceOS
  last_seen_at: string
  updated_at?: string
}

export interface CloudLinkRow {
  id: string
  user_id?: string
  device_key: string
  peer_key: string
  peer_name: string
  peer_type: DeviceType
  peer_os: DeviceOS
  transport: string
  trusted_at?: string
  updated_at: string
}

export interface CloudSnapshot {
  devices: CloudDeviceRow[]
  links: CloudLinkRow[]
}

function client() {
  if (!supabase) throw new Error('云同步服务尚未开通')
  return supabase
}

export async function upsertCloudDevice(
  userId: string,
  device: { key: string; name: string; type: DeviceType; os: DeviceOS },
): Promise<void> {
  const now = new Date().toISOString()
  const { error } = await client()
    .from('trust_devices')
    .upsert(
      {
        user_id: userId,
        device_key: device.key,
        name: device.name,
        device_type: device.type,
        os: device.os,
        last_seen_at: now,
        updated_at: now,
      },
      { onConflict: 'user_id,device_key' },
    )
  if (error) throw new Error('设备同步失败')
}

export async function upsertCloudLink(
  userId: string,
  selfKey: string,
  peer: { key: string; name: string; type: DeviceType; os: DeviceOS; transport: string },
): Promise<void> {
  const now = new Date().toISOString()
  const { error } = await client()
    .from('trust_links')
    .upsert(
      {
        user_id: userId,
        device_key: selfKey,
        peer_key: peer.key,
        peer_name: peer.name,
        peer_type: peer.type,
        peer_os: peer.os,
        transport: peer.transport,
        updated_at: now,
      },
      { onConflict: 'user_id,device_key,peer_key' },
    )
  if (error) throw new Error('信任关系同步失败')
}

export async function deleteCloudLink(userId: string, selfKey: string, peerKey: string): Promise<void> {
  const { error } = await client()
    .from('trust_links')
    .delete()
    .eq('user_id', userId)
    .eq('device_key', selfKey)
    .eq('peer_key', peerKey)
  if (error) throw new Error('移除信任关系失败')
}

/** 清理本机视角下已断开、且不是云端主动信任的旧关系 */
export async function pruneCloudLinks(userId: string, selfKey: string, keepPeerKeys: string[]): Promise<void> {
  const sb = client()
  const { data, error } = await sb
    .from('trust_links')
    .select('peer_key, transport')
    .eq('user_id', userId)
    .eq('device_key', selfKey)
  if (error) throw new Error('读取信任关系失败')
  const stale = ((data ?? []) as Array<{ peer_key: string; transport: string }>)
    .filter((row) => row.transport !== 'cloud' && row.peer_key && !keepPeerKeys.includes(row.peer_key))
    .map((row) => row.peer_key)
  if (stale.length === 0) return
  const { error: deleteError } = await sb
    .from('trust_links')
    .delete()
    .eq('user_id', userId)
    .eq('device_key', selfKey)
    .in('peer_key', stale)
  if (deleteError) throw new Error('清理信任关系失败')
}

export async function fetchCloudSnapshot(userId: string): Promise<CloudSnapshot> {
  const sb = client()
  const [devices, links] = await Promise.all([
    sb
      .from('trust_devices')
      .select('id, device_key, name, device_type, os, last_seen_at, updated_at')
      .eq('user_id', userId)
      .order('last_seen_at', { ascending: false })
      .limit(50),
    sb
      .from('trust_links')
      .select('id, device_key, peer_key, peer_name, peer_type, peer_os, transport, trusted_at, updated_at')
      .eq('user_id', userId)
      .order('updated_at', { ascending: false })
      .limit(200),
  ])
  if (devices.error) throw new Error('读取云端设备失败')
  if (links.error) throw new Error('读取云端信任关系失败')
  return {
    devices: (devices.data ?? []) as CloudDeviceRow[],
    links: (links.data ?? []) as CloudLinkRow[],
  }
}
