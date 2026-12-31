import type { RequestInit, Response } from 'undici';

// Initialize Node's lazy fetch dispatcher first. A static import would let
// Undici 7 install its HTTP/1.1 default for unrelated global fetch calls.
void globalThis.Request;
const { Agent, fetch }: typeof import('undici') = require('undici');
const dispatcher = new Agent({ allowH2: false });

export function fetchHttp1(url: string, init?: RequestInit): Promise<Response> {
    return fetch(url, { ...init, dispatcher });
}
