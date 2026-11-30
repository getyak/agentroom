import { mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { createHash } from 'node:crypto';

const providerId = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/;
const supportedApis = new Set(['openai-completions', 'openai-responses', 'anthropic-messages', 'google-generative-ai']);
const catalogRoutes = new Map([['deepseek', { api: 'openai-completions', baseUrl: 'https://api.deepseek.com' }]]);
const unsafeKeys = new Set(['oauth', 'env', '__proto__', 'constructor', 'prototype']);
const allowedEnv = new Set(['PATH', 'TMPDIR', 'TMP', 'TEMP', 'LANG', 'LC_ALL', 'HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY', 'NO_PROXY',
  'https_proxy', 'http_proxy', 'all_proxy', 'no_proxy', 'SSL_CERT_FILE', 'SSL_CERT_DIR']);
const record = value => value && typeof value === 'object' && !Array.isArray(value);
const literal = value => typeof value === 'string' && value.length > 0 && !/[\u0000-\u001f\u007f$]/u.test(value) && !value.startsWith('!');
const unsupported = () => new Error('Pi 的联邦执行需要固定凭据和可隔离的模型提供商配置');

async function readConfig(directory, name, auth = false) {
  let file;
  try {
    file = await open(join(directory, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = await file.stat();
    if (!info.isFile() || info.size > 524288 || (info.mode & (auth ? 0o077 : 0o022)) || (process.getuid && info.uid !== process.getuid())) throw unsupported();
    const value = JSON.parse((await file.readFile('utf8')).replace(/^\uFEFF/, ''));
    if (!record(value)) throw unsupported();
    return value;
  } catch (error) {
    if (error?.code === 'ENOENT') return {};
    throw unsupported();
  } finally { await file?.close(); }
}

function endpoint(value) {
  if (!literal(value)) return false;
  try {
    const url = new URL(value);
    return !url.username && !url.password && !url.hash && (url.protocol === 'https:' ||
      (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)));
  } catch { return false; }
}

const fields = (value, schema) => record(value) && Object.entries(value).every(([key, field]) => Object.hasOwn(schema, key) && schema[key](field));
const boolean = value => typeof value === 'boolean';
const finite = value => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const positive = value => Number.isSafeInteger(value) && value > 0;
const modelId = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:/@+-]{0,159}$/.test(value);
const headers = value => record(value) && Object.entries(value).every(([name, header]) => /^[A-Za-z0-9-]{1,80}$/.test(name) && literal(header));
const api = value => supportedApis.has(value);
const modelFields = {
  id: modelId, name: value => literal(value) && value.length <= 160, api, baseUrl: endpoint, headers, authHeader: boolean,
  reasoning: boolean, input: value => Array.isArray(value) && value.every(type => ['text', 'image'].includes(type)),
  contextWindow: positive, maxTokens: positive,
  cost: value => fields(value, { input: finite, output: finite, cacheRead: finite, cacheWrite: finite }),
  compat: value => fields(value, { supportsStrictMode: boolean, requiresReasoningContentOnAssistantMessages: boolean,
    thinkingFormat: value => typeof value === 'string' && /^[a-zA-Z0-9-]{1,32}$/.test(value) }),
};
const modelOverrides = Object.fromEntries(Object.entries(modelFields).filter(([key]) => !['id', 'api', 'baseUrl'].includes(key)));
const providerFields = {
  api, baseUrl: endpoint, apiKey: literal, headers, authHeader: boolean,
  models: value => Array.isArray(value) && value.length <= 1000 && value.every(model => fields(model, modelFields) && modelId(model.id)),
  modelOverrides: value => record(value) && Object.entries(value).every(([id, model]) => modelId(id) && !unsafeKeys.has(id) && fields(model, modelOverrides)),
};

function route(provider, definition, model) {
  const fallback = catalogRoutes.get(provider);
  const api = model?.api ?? definition?.api ?? fallback?.api;
  const baseUrl = model?.baseUrl ?? definition?.baseUrl ?? fallback?.baseUrl;
  if (supportedApis.has(api) && endpoint(baseUrl)) return { api, baseUrl: new URL(baseUrl).href };
}

async function guestConfigs(deps) {
  const env = deps.env || process.env;
  const directory = env.PI_CODING_AGENT_DIR || join(deps.home || homedir(), '.pi/agent');
  const [auth, catalog] = await Promise.all([readConfig(directory, 'auth.json', true), readConfig(directory, 'models.json')]);
  const definitions = record(catalog.providers) ? catalog.providers : {};
  const configs = new Map();
  for (const provider of new Set([...Object.keys(auth), ...Object.keys(definitions)])) {
    if (!providerId.test(provider) || unsafeKeys.has(provider)) continue;
    const credential = Object.hasOwn(auth, provider) ? auth[provider] : undefined;
    const definition = Object.hasOwn(definitions, provider) ? definitions[provider] : undefined;
    if (definition !== undefined && !fields(definition, providerFields)) continue;
    if (!catalogRoutes.has(provider) && !definition?.models?.length) continue;
    if ((definition?.models ?? []).some(model => !route(provider, definition, model)) ||
        (catalogRoutes.has(provider) && !route(provider, definition))) continue;
    // Pin the same credential precedence as Pi, with file-backed API keys.
    if (credential !== undefined && (!record(credential) || credential.type !== 'api_key' || Object.keys(credential).some(key => !['type', 'key'].includes(key)) || !literal(credential.key))) continue;
    if (!credential && !literal(definition?.apiKey)) continue;
    const fingerprint = createHash('sha256').update(JSON.stringify({ provider, credential, definition })).digest('hex');
    configs.set(provider, { credential, definition, fingerprint });
  }
  return configs;
}

export async function piGuestBindings(deps = {}) {
  return new Map([...await guestConfigs(deps)].map(([provider, config]) => [provider, config.fingerprint]));
}

export async function guestPiSession(workspace, deps, execution, expectedFingerprint) {
  const provider = execution?.provider;
  const config = (await guestConfigs(deps)).get(provider);
  if (!config || config.fingerprint !== expectedFingerprint || typeof execution?.model !== 'string') throw unsupported();
  const selectedModel = config.definition?.models?.find(model => model.id === execution.model);
  if (!selectedModel && !catalogRoutes.has(provider)) throw unsupported();
  const selectedRoute = route(provider, config.definition, selectedModel);
  if (!selectedRoute) throw unsupported();
  const home = await mkdtemp(join(workspace, 'guest-home-'));
  const close = () => rm(home, { recursive: true, force: true });
  try {
    const settings = { defaultProvider: provider, defaultModel: execution.model, defaultThinkingLevel: execution.thinking };
    const auth = config.credential ? { [provider]: config.credential } : {};
    const models = config.definition ? { providers: { [provider]: config.definition } } : {};
    for (const [name, value] of [['settings.json', settings], ['auth.json', auth], ['models.json', models]]) {
      await writeFile(join(home, name), JSON.stringify(value), { mode: 0o600, flag: 'wx' });
    }
    const env = Object.fromEntries(Object.entries(deps.env || process.env).filter(([name]) => allowedEnv.has(name)));
    return { deps: { ...deps, assistantManager: undefined, piGuest: { provider, model: execution.model, ...selectedRoute }, home,
      env: { ...env, HOME: home, PI_CODING_AGENT_DIR: home, PI_CODING_AGENT_SESSION_DIR: join(home, 'sessions') } }, close };
  } catch (error) { await close(); throw error; }
}
