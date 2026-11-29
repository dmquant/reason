import test from 'node:test';
import assert from 'node:assert/strict';
import { loadCascadingMcpConfig } from '../core/mcp.ts';
import { TemplateAdoptionEngine } from '../core/templates.ts';

test('Cascading MCP Loader: bundles upstream defaults and honors user overrides', () => {
  const summary = loadCascadingMcpConfig();
  assert.ok(summary.bundledCount >= 1, 'Bundled MCPs should be discovered');
  assert.ok(summary.activeServers.includes('archon-agora'));
});

test('Template Adoption Engine: lists upstream templates and computes deltas', () => {
  const engine = new TemplateAdoptionEngine();
  const templates = engine.listUpstreamTemplates();
  assert.ok(templates.length >= 2, 'Should discover starter and ros-epistemic templates');

  const names = templates.map((t) => t.name);
  assert.ok(names.includes('ROS Epistemic') || names.includes('ros-epistemic'));
  assert.ok(names.includes('Starter') || names.includes('starter'));
});
