import type { Contact } from './types';

type DirectoryEntry = { added?: boolean; externalGuest?: boolean; groupLegacy?: boolean } & Partial<Pick<Contact, 'id' | 'name' | 'systemRole'>>;
type AgentDirectoryState = DirectoryEntry & Pick<Contact, 'kind'> & Partial<Pick<Contact,
  'agentOrigin' | 'availability' | 'binding' | 'connectionType' | 'chatBackend' | 'configurationError' | 'execution' | 'presence'>>;
type DisplayContact = Pick<Contact, 'kind' | 'name'> & Partial<Pick<Contact,
  'agentOrigin' | 'avatarService' | 'binding' | 'handle' | 'nameSource' | 'presence' | 'providerName' | 'sourceName'>>;
type ComparableContact = AgentDirectoryState & DisplayContact & Pick<Contact, 'id'>;

export function directoryContacts<T extends DirectoryEntry>(contacts: readonly T[], guideContactId?: string): T[];
export function savedContacts<T extends DirectoryEntry>(contacts: readonly T[], guideContactId?: string): T[];
export function canStartContactChat(contact: { kind: string; availability?: string }): boolean;
export function agentDirectoryGroup(contact: AgentDirectoryState): 'ready' | 'offline' | 'setup';
export function isPriorityAgent(contact: AgentDirectoryState): boolean;
export function contactDisplayName(contact: DisplayContact): string;
export function compareDirectoryContacts(a: ComparableContact, b: ComparableContact): number;
