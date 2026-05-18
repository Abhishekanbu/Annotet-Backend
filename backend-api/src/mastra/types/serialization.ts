/**
 * Serialization utilities for Map objects.
 * Maps don't serialize to JSON: JSON.stringify(new Map()) → {}
 */

export interface CVETeamMappingSerializable {
  cveTeamMap: Array<[string, { teamName: string; vulnCount: number }[]]>;
}

export interface CVETeamMapping {
  cveTeamMap: Map<string, { teamName: string; vulnCount: number }[]>;
}

export function serializeCVETeamMapping(
  mapping: CVETeamMapping | null | undefined
): CVETeamMappingSerializable | null {
  if (!mapping?.cveTeamMap) return null;
  return {
    cveTeamMap: Array.from(mapping.cveTeamMap.entries())
  };
}

export function deserializeCVETeamMapping(
  serialized: CVETeamMappingSerializable | null | undefined
): CVETeamMapping | null {
  if (!serialized?.cveTeamMap || !Array.isArray(serialized.cveTeamMap)) {
    return null;
  }
  return {
    cveTeamMap: new Map(serialized.cveTeamMap)
  };
}
