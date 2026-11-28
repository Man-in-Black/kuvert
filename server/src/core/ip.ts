/**
 * Client-Netz für Begrenzungen (Rate-Limits): IPv4 einzeln, IPv6 je /64-Netz. Ein einzelner Anschluss bekommt
 * meist ein ganzes /64 und könnte sonst mit beliebig vielen Adressen jede Grenze je IP umgehen.
 * IPv4-gemappte IPv6-Adressen (::ffff:1.2.3.4) zählen als IPv4. req.ip beachtet TRUST_PROXY.
 */
import type { FastifyRequest } from 'fastify';
import { normalizeIP } from '@fastify/rate-limit';

export const IPV6_BUCKET_PREFIX = 64;

/** Netz-Schlüssel einer IP-Adresse (z. B. "2001:db8:1:2::" für 2001:db8:1:2:abcd::1) */
export function ipNet(ip: string): string {
  try {
    return normalizeIP(ip.trim().replace(/%.*$/, ''), IPV6_BUCKET_PREFIX);
  } catch {
    return ip;
  }
}

/** keyGenerator für @fastify/rate-limit */
export const byNet = (req: FastifyRequest): string => ipNet(req.ip);
