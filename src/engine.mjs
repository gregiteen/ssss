/**
 * Compatibility façade for the pre-0.9 `createEngine().processOperation()` API.
 * All behavior delegates to the shared kernel; this file contains no second
 * mutation implementation. New hosts should import `@gregiteen/ssss-cli/kernel`.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createKernel } from './kernel.mjs';
import { createCapabilityAuthorizer } from './authorization.mjs';
import { eventSigner } from './event-chain.mjs';
import { FileSystemVfs } from './vfs.mjs';
import { JsonlEventStore } from './events.mjs';
import { createValidator } from './validator.mjs';
import { loadRegistries, resolvePrimitiveDefinition } from './registry.mjs';
import { parseDocument } from './frontmatter.mjs';

export function resolveContainedPath(vaultRoot, vfsPath) {
  if (typeof vfsPath !== 'string' || !vfsPath || vfsPath.includes('\0') || vfsPath.includes('\\') || vfsPath.startsWith('/')) {
    throw new Error(`Unsafe VFS path '${vfsPath}'.`);
  }
  const parts = vfsPath.split('/');
  if (parts.some((part) => !part || part === '.' || part === '..')) throw new Error(`Unsafe VFS path '${vfsPath}'.`);
  const root = path.resolve(vaultRoot);
  const target = path.resolve(root, ...parts);
  if (target === root || !target.startsWith(`${root}${path.sep}`)) throw new Error(`VFS path '${vfsPath}' escapes the vault root.`);
  return target;
}

/**
 * Translate pre-0.9 role permissions into 0.9 capabilities (spec §6.6). A role
 * could grant `write:<type>`, `*:<type>`, `write:*`, or `*:*`; the kernel asks
 * for `<qualified_type>:<action>`. Unknown types and `read:*` pass through
 * unchanged, which grants nothing extra.
 */
export function legacyRoleCapabilities(permissions, registrySet) {
  const capabilities = new Set();
  for (const permission of Array.isArray(permissions) ? permissions : []) {
    if (typeof permission !== 'string') continue;
    capabilities.add(permission);
    if (permission === 'write:*' || permission === '*:*') { capabilities.add('*:*'); continue; }
    const match = permission.match(/^(write|\*):(.+)$/);
    const definition = match && resolvePrimitiveDefinition(registrySet, match[2]);
    if (definition?.qualified_type) {
      capabilities.add(`${definition.qualified_type}:*`);
      const prefix = definition.qualified_type.includes(':')
        ? definition.qualified_type.split(':')[0]
        : 'ssss';
      for (const alias of definition.aliases || []) {
        capabilities.add(`${prefix}:${alias}:*`);
        capabilities.add(`write:${alias}`);
        capabilities.add(`*:${alias}`);
      }
    }
  }
  return [...capabilities];
}

const VALID_PRINCIPAL_KINDS = new Set(['human', 'agent', 'service', 'system']);
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isUnsafeActorShape(actor) {
  if (!actor || typeof actor !== 'object' || Array.isArray(actor)) return true;
  const proto = Object.getPrototypeOf(actor);
  if (proto !== Object.prototype && proto !== null) return true;
  for (const key of Object.getOwnPropertyNames(actor)) {
    if (FORBIDDEN_KEYS.has(key)) return true;
  }
  if (!Object.hasOwn(actor, 'role') || typeof actor.role !== 'string' || !actor.role) return true;
  if (FORBIDDEN_KEYS.has(actor.role)) return true;
  return false;
}

/**
 * Create a host-side principal verifier using private object-identity bindings.
 * Only actors returned by bindActor are recognized; reflected properties,
 * copies and proxies cannot manufacture a binding. A wildcard capability
 * does not imply system identity. Workspace scope must be granted explicitly.
 */
export function createHostPrincipalVerifier(grants = {}) {
  const boundActors = new WeakMap();
  const grantMap = new Map();
  if (grants && typeof grants === 'object') {
    for (const principalId of Object.keys(grants)) {
      if (!principalId || FORBIDDEN_KEYS.has(principalId)) continue;
      const entry = grants[principalId];
      if (!entry || typeof entry !== 'object') continue;
      if (entry.kind !== undefined && !VALID_PRINCIPAL_KINDS.has(entry.kind)) {
        throw new Error(`Invalid principal kind '${entry.kind}' for grant '${principalId}'.`);
      }
      const capabilities = Array.isArray(entry.capabilities)
        ? entry.capabilities.filter((cap) => typeof cap === 'string')
        : [];
      const workspaceIds = Array.isArray(entry.workspaceIds)
        ? entry.workspaceIds.filter((ws) => typeof ws === 'string')
        : [];
      const authentication = entry.authentication && typeof entry.authentication.provider === 'string'
        ? { ...entry.authentication }
        : { provider: 'host-principal-verifier', assurance: 'verified' };
      grantMap.set(principalId, {
        id: typeof entry.id === 'string' && entry.id ? entry.id : principalId,
        kind: entry.kind,
        workspaceIds,
        capabilities,
        authentication,
      });
    }
  }

  function bindActor(principalId) {
    if (typeof principalId !== 'string' || !principalId || FORBIDDEN_KEYS.has(principalId)) {
      throw new Error('bindActor requires a valid non-empty principalId.');
    }
    const actor = { id: principalId };
    boundActors.set(actor, principalId);
    return Object.freeze(actor);
  }

  function verifyPrincipal(envelope) {
    const actor = envelope?.actor;
    if (!actor || typeof actor !== 'object') return null;
    const principalId = boundActors.get(actor);
    if (typeof principalId !== 'string' || !grantMap.has(principalId)) return null;
    if (Object.hasOwn(actor, 'id') && actor.id !== principalId) return null;
    const grant = grantMap.get(principalId);
    const capabilities = [...grant.capabilities];
    const workspaceIds = [...grant.workspaceIds];
    const kind = grant.kind ?? 'service';
    return {
      id: grant.id,
      kind,
      workspaceIds,
      capabilities,
      authentication: { ...grant.authentication },
    };
  }

  return { verifyPrincipal, bindActor };
}

function legacyPrincipal(envelope, vaultRoot, callOptions = {}, registrySet = null, opts = {}) {
  if (callOptions.principal) return callOptions.principal;
  if (isUnsafeActorShape(envelope?.actor)) return null;
  const role = envelope.actor.role;
  const allowLegacySystemWildcard = opts.allowLegacySystemWildcard !== false;
  const normalizedRole = role.toLowerCase();
  if (!allowLegacySystemWildcard && (normalizedRole === 'system' || normalizedRole === 'admin')) {
    return null;
  }
  let capabilities = [];
  let kind = 'human';
  if (role === 'system') { kind = 'system'; capabilities = ['*:*']; }
  else if (role === 'admin') capabilities = ['*:*'];
  else if (/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(role)) {
    const roleFile = path.join(vaultRoot, 'roles', role, 'ROLE.md');
    if (fs.existsSync(roleFile)) {
      try { capabilities = legacyRoleCapabilities(parseDocument(fs.readFileSync(roleFile, 'utf8')).data.permissions, registrySet); }
      catch { capabilities = []; }
    }
  }
  return {
    id: `legacy-role:${role}`,
    kind,
    workspaceIds: [envelope.workspace_id],
    capabilities,
    authentication: { provider: 'legacy-engine-adapter', assurance: 'adapter-verified' },
  };
}

class LegacyLeaseAdapter {
  constructor(root) { this.root = root; }
  #file(workspaceId, target) {
    const key = crypto.createHash('sha256').update(String(target)).digest('hex');
    return path.join(this.root, workspaceId, `${key}.lease.json`);
  }
  isRequired(workspaceId, target) {
    const file = this.#file(workspaceId, target);
    if (!fs.existsSync(file)) return false;
    try {
      const lease = JSON.parse(fs.readFileSync(file, 'utf8'));
      return new Date(lease.expires_at).getTime() > Date.now();
    } catch { return true; }
  }
  async verify(input) {
    const file = this.#file(input.workspace_id, input.target);
    if (!fs.existsSync(file)) return { valid: false, reason: 'Required lease is missing.' };
    try {
      const lease = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (new Date(lease.expires_at).getTime() <= Date.now()) return { valid: true, expired: true };
      if (!input.lease_id) return { valid: false, reason: 'Path is leased; lease_id is required.' };
      if (lease.lease_id !== input.lease_id) return { valid: false, reason: 'Lease mismatch.' };
      return { valid: true, lease };
    } catch { return { valid: false, reason: 'Lease state is unreadable.' }; }
  }
}

export function createEngine(options = {}) {
  const strictProfile = Boolean(options.strictProfile);
  const strictPrincipal = strictProfile || Boolean(options.strictPrincipal);
  const allowLegacySystemWildcard = strictProfile ? false : options.allowLegacySystemWildcard !== false;
  const requirePostQuantumEvents = strictProfile ? true : Boolean(options.requirePostQuantumEvents);
  const systemBypass = strictProfile ? options.systemBypass === true : options.systemBypass !== false;
  if (strictPrincipal && typeof options.verifyPrincipal !== 'function') {
    throw new Error(
      strictProfile
        ? 'createEngine with strictProfile: true requires a verifyPrincipal function.'
        : 'createEngine with strictPrincipal: true requires a verifyPrincipal function.',
    );
  }
  if (strictProfile) {
    eventSigner(options.eventSigning, { requirePostQuantum: true });
  }
  // `registryNames` scopes the load to specific extension namespaces: a registry
  // directory may hold unrelated product extensions that collide by name (§5.6).
  const registrySet = options.registrySet
    || loadRegistries(options.registryDir, options.registryNames ? { only: options.registryNames } : {});
  const validator = options.validator || createValidator({ registrySet });
  const kernels = new Map();
  const legacyLease = typeof options.leaseStore === 'string' ? new LegacyLeaseAdapter(options.leaseStore) : options.leaseStore;
  const customAuthorizer = options.authorize
    || ((strictProfile || options.systemBypass !== undefined || options.policyFloors)
      ? createCapabilityAuthorizer({ systemBypass, policyFloors: options.policyFloors })
      : undefined);

  function bound(vaultRoot, eventLogDir, dryRun = false) {
    const key = `${path.resolve(vaultRoot)}\0${eventLogDir ? path.resolve(eventLogDir) : ''}\0${dryRun ? 'preview' : 'write'}`;
    if (!kernels.has(key)) {
      const eventRoot = eventLogDir || path.join(vaultRoot, '.events');
      const open = { createRoot: !dryRun };
      kernels.set(key, createKernel({
        vfs: new FileSystemVfs(vaultRoot, open),
        eventStore: new JsonlEventStore(eventRoot, { ...open, signing: options.eventSigning, requirePostQuantum: requirePostQuantumEvents }),
        leaseStore: legacyLease,
        validator,
        ...(customAuthorizer ? { authorize: customAuthorizer } : {}),
      }));
    }
    return kernels.get(key);
  }

  return {
    async processOperation(envelope, vaultRoot, callOptions = {}) {
      const principal = strictPrincipal
        ? await options.verifyPrincipal(envelope, callOptions)
        : typeof options.verifyPrincipal === 'function'
          ? await options.verifyPrincipal(envelope, callOptions)
          : legacyPrincipal(envelope, vaultRoot, callOptions, registrySet, { allowLegacySystemWildcard });
      const response = await bound(vaultRoot, callOptions.eventLogDir, Boolean(envelope.dry_run)).execute(envelope, {
        ...callOptions,
        principal,
        requireLease: legacyLease?.isRequired?.(envelope.workspace_id, envelope.path) || false,
      });
      // Preserve the pre-0.9 façade's unqualified validation type while the
      // canonical kernel and events use qualified identities.
      if (response.validation) {
        if (response.validation.type?.startsWith('ssss:')) response.validation.type = response.validation.type.slice('ssss:'.length);
        else if (!response.validation.type && typeof envelope.content === 'string' && envelope.type === 'operation') {
          try { response.validation.type = parseDocument(envelope.content).data.type || null; } catch {}
        }
      }
      return response;
    },
    /** Resolve commit intents a crashed writer left in this vault (spec §6.3). */
    async recover(vaultRoot, callOptions = {}) {
      return bound(vaultRoot, callOptions.eventLogDir).recover();
    },
    resolveContainedPath,
    _types: registrySet.types,
    _registry: registrySet,
  };
}
