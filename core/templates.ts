// Non-Destructive Template & Artifact Adoption Engine
// Compares upstream templates and showcase artifacts against a user's active workspace,
// allowing seamless discovery and additive adoption without clobbering existing settings.

import { readdirSync, readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import type { Kernel } from './kernel.ts';

export interface UpstreamTemplateSummary {
  name: string;
  description?: string;
  seats: { name: string; role: string }[];
}

export interface WorkspaceAdoptionDelta {
  personId: string;
  personName: string;
  templateName: string;
  newSeatsAvailable: { name: string; role: string; instructions: string }[];
}

export class TemplateAdoptionEngine {
  private repoDir: string;

  constructor(repoDir?: string) {
    this.repoDir = repoDir || path.resolve(import.meta.dirname, '..');
  }

  /**
   * List all available upstream workspace templates in templates/workspaces/
   */
  listUpstreamTemplates(): UpstreamTemplateSummary[] {
    const dir = path.join(this.repoDir, 'templates', 'workspaces');
    if (!existsSync(dir)) return [];
    const entries = readdirSync(dir, { withFileTypes: true });
    const templates: UpstreamTemplateSummary[] = [];

    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const wsFile = path.join(dir, ent.name, 'workspace.json');
      if (existsSync(wsFile)) {
        try {
          const raw = JSON.parse(readFileSync(wsFile, 'utf8'));
          templates.push({
            name: raw.name || ent.name,
            description: raw.description,
            seats: (raw.seats || []).map((s: any) => ({ name: s.name, role: s.role })),
          });
        } catch (_) {}
      }
    }
    return templates;
  }

  /**
   * Check if an active person's workspace is missing any seats from a specified template
   */
  computeAdoptionDelta(kernel: Kernel, personId: string, templateSlug: string): WorkspaceAdoptionDelta | null {
    const person = kernel.state.people.get(personId);
    if (!person) return null;

    const wsFile = path.join(this.repoDir, 'templates', 'workspaces', templateSlug, 'workspace.json');
    if (!existsSync(wsFile)) return null;

    const raw = JSON.parse(readFileSync(wsFile, 'utf8'));
    const templateSeats: { name: string; role: string; instructions: string }[] = raw.seats || [];

    // Existing seats in this user's workspace
    const existingNames = new Set(
      [...kernel.state.seats.values()]
        .filter((s) => s.person === personId)
        .map((s) => s.name.toLowerCase())
    );

    const newSeatsAvailable = templateSeats.filter(
      (ts) => !existingNames.has(ts.name.toLowerCase())
    );

    return {
      personId,
      personName: person.name,
      templateName: raw.name || templateSlug,
      newSeatsAvailable,
    };
  }

  /**
   * Adopt new seats into a person's workspace in a non-destructive, additive fashion
   */
  adoptNewSeats(kernel: Kernel, personId: string, templateSlug: string): string[] {
    const delta = this.computeAdoptionDelta(kernel, personId, templateSlug);
    if (!delta || !delta.newSeatsAvailable.length) return [];

    const adopted: string[] = [];
    for (const s of delta.newSeatsAvailable) {
      // Kernel emits 'seat.added' event into the append-only WAL
      kernel.emit('seat.added', { kind: 'person', id: personId }, 'measured', {
        id: `s_${Math.random().toString(16).slice(2, 14)}`,
        person: personId,
        name: s.name,
        role: s.role,
        instructions: s.instructions,
        hand: 'auto',
      });
      adopted.push(s.name);
    }
    return adopted;
  }
}
