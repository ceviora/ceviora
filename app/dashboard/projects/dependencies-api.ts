import { call, enc, isObject, type ApiResult } from '../_shared/http';
import type {
  DependencyItem as ServerItem,
  DependencyPage as ServerPage,
  DependencySource as ServerSource,
} from '@/app/lib/supply-chain/project-dependencies';

export type DependencyRelation = ServerItem['relation'];
/** (`relation` and `directKnown` are absent in an answer of an older server: then nothing is said about them) */
export type DependencyItem = Omit<ServerItem, 'relation'> &
  Partial<Pick<ServerItem, 'relation'>>;
type DependencySource = Omit<ServerSource, 'lastSeenAt' | 'directKnown'> & {
  lastSeenAt: string;
  directKnown?: boolean;
};
export type DependencyPage = Omit<ServerPage, 'sources' | 'items'> & {
  sources: DependencySource[];
  items: DependencyItem[];
};

const isStr = (v: unknown): v is string => typeof v === 'string';
const isStrOrNull = (v: unknown): v is string | null => v === null || isStr(v);
const isCount = (v: unknown): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= 0;

function readSource(raw: unknown): DependencySource | null {
  if (
    !isObject(raw) ||
    !isStr(raw['lockfileKind']) ||
    !isStr(raw['ref']) ||
    !isCount(raw['componentCount']) ||
    !isStr(raw['lastSeenAt'])
  )
    return null;
  return {
    lockfileKind: raw['lockfileKind'],
    ref: raw['ref'],
    componentCount: raw['componentCount'],
    lastSeenAt: raw['lastSeenAt'],
    ...(typeof raw['directKnown'] === 'boolean'
      ? { directKnown: raw['directKnown'] }
      : {}),
  };
}

const FINDINGS: readonly DependencyItem['finding'][] = [
  'malicious',
  'vulnerable',
  null,
];

export const RELATIONS: readonly DependencyRelation[] = [
  'direct',
  'transitive',
  'unknown',
];

/** Where a package comes from; anything that is not of the promised shape says nothing. */
function readVia(raw: unknown): Pick<ServerItem, 'via'> {
  return isObject(raw) &&
    Array.isArray(raw['names']) &&
    raw['names'].every(isStr) &&
    typeof raw['more'] === 'boolean'
    ? { via: { names: raw['names'], more: raw['more'] } }
    : {};
}

function readItem(raw: unknown): DependencyItem | null {
  if (
    !isObject(raw) ||
    !isStr(raw['ecosystem']) ||
    !isStr(raw['name']) ||
    !isStr(raw['version'])
  )
    return null;
  const finding = FINDINGS.find(f => f === raw['finding']);
  if (finding === undefined) return null;
  const relation = RELATIONS.find(r => r === raw['relation']);
  return {
    ecosystem: raw['ecosystem'],
    name: raw['name'],
    version: raw['version'],
    finding,
    ...(relation ? { relation } : {}),
    ...readVia(raw['via']),
  };
}

/** How many packages are of each relation; absent in an answer of an older server or of another shape. */
function readRelations(raw: unknown): Pick<ServerPage, 'relations'> {
  if (!isObject(raw)) return {};
  const { direct, transitive, unknown } = raw;
  return isCount(direct) && isCount(transitive) && isCount(unknown)
    ? { relations: { direct, transitive, unknown } }
    : {};
}

/** The page, or undefined when any part of it is not of the promised shape: an error, never an empty list. */
export function readDependencyPage(body: unknown): DependencyPage | undefined {
  if (
    !isObject(body) ||
    !Array.isArray(body['sources']) ||
    !Array.isArray(body['items']) ||
    !isCount(body['total']) ||
    !isStrOrNull(body['nextCursor'])
  )
    return undefined;
  const sources = body['sources'].map(readSource);
  const items = body['items'].map(readItem);
  if (sources.includes(null) || items.includes(null)) return undefined;
  return {
    sources: sources as DependencySource[],
    items: items as DependencyItem[],
    total: body['total'],
    nextCursor: body['nextCursor'],
    ...readRelations(body['relations']),
  };
}

/** The call of the project screen's dependency list (the same-origin session cookie; nothing is attached by hand). */
export interface DependenciesApi {
  listDependencies(
    projectId: string,
    signal?: AbortSignal,
    /** The next page, of the relation of the page before it */
    cursor?: string,
    /** Only the packages of this relation (the first page) */
    relation?: DependencyRelation
  ): Promise<ApiResult<DependencyPage>>;
}

export const dependenciesApi: DependenciesApi = {
  listDependencies: (projectId, signal, cursor, relation) =>
    call(
      `/api/supply-chain/projects/${enc(projectId)}/dependencies${cursor ? `?cursor=${enc(cursor)}` : relation ? `?relation=${relation}` : ''}`,
      { signal },
      readDependencyPage
    ),
};
