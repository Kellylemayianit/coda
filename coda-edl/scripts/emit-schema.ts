import { writeFileSync } from 'node:fs';
import { z } from 'zod';
import { EDL, Op, Proposal } from '../src/schema';

// JSON Schemas for MCP tool definitions and LLM tool/response_format use.
const out = { 'edl.schema.json': EDL, 'op.schema.json': Op, 'proposal.schema.json': Proposal };
for (const [file, schema] of Object.entries(out)) {
  writeFileSync(new URL(`../schema/${file}`, import.meta.url), JSON.stringify(z.toJSONSchema(schema), null, 2));
  console.log('wrote schema/' + file);
}
