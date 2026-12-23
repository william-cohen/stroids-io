/**
 * Where the one World lives. A Durable Object is placed near its first `get()` (the location
 * hint is honoured only then, best effort) and never moves. So moving the world means a new
 * name: the old World stays where it was, empty, costing nothing.
 *
 * - `world`, `enam` (eastern North America): the first deploy, 23 Dec 2026. 261 ms from Australia.
 * - `world-oc`, `oc` (Oceania): the owner's choice on 23 Dec 2026, since most players are in Australia.
 *
 * https://developers.cloudflare.com/durable-objects/reference/data-location/
 * (Kept out of index.ts: a Worker module may export only handlers and Durable Object classes.)
 */
export const WORLD_NAME = 'world-oc';
export const WORLD_LOCATION_HINT: DurableObjectLocationHint = 'oc';
