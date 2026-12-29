/**
 * A query value used as an id (`?team=`, `?incident=`): one short string, or nothing. Only compared with ids the API returned.
 *
 * Kept out of the 'use client' TeamScreenFrame module so that server pages can call it
 * (a function exported from a client module is a client reference on the server).
 */
export const idParam = (value: string | string[] | undefined): string | null =>
  typeof value === 'string' && value.length > 0 && value.length <= 64
    ? value
    : null;
