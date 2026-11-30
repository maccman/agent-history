import crypto from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { readJson, writeFileAtomic } from './fsutil.js'
import type { Paths } from './paths.js'

export interface MachineIdentity {
  machine_key: string
  /** Folder name under machines/ in the mirror; fixed at first run. */
  folder: string
  created_at: string
}

export interface MachineInfo extends MachineIdentity {
  hostname: string
  os: string
  os_version: string
  arch: string
  home_dir: string
  updated_at: string
}

function slug(text: string): string {
  return text
    .toLowerCase()
    .replace(/\.local$/, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 40)
}

/** This Mac's identity, created on first use and stored locally. */
export function loadMachine(paths: Paths): MachineIdentity {
  const existing = readJson<MachineIdentity>(paths.machineIdPath)
  if (existing?.machine_key && existing.folder) {
    return existing
  }
  const key = crypto.randomUUID()
  const identity: MachineIdentity = {
    machine_key: key,
    folder: `${slug(os.hostname()) || 'mac'}-${key.slice(0, 8)}`,
    created_at: new Date().toISOString(),
  }
  writeFileAtomic(
    paths.machineIdPath,
    JSON.stringify(identity, null, 2),
    paths.tmpDir,
  )
  return identity
}

export function machineInfo(
  identity: MachineIdentity,
  paths: Paths,
): MachineInfo {
  return {
    ...identity,
    hostname: os.hostname(),
    os: os.platform(),
    os_version: os.release(),
    arch: os.arch(),
    home_dir: paths.home,
    updated_at: new Date().toISOString(),
  }
}

export function machineMirrorDir(
  paths: Paths,
  identity: MachineIdentity,
): string {
  return path.join(paths.mirrorRoot, 'machines', identity.folder)
}
