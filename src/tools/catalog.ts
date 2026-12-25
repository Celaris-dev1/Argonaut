/**
 * The built-in tools every session gets, except subagent tools (which live in
 * `subagent.ts` because they need the loop). Kept in its own module so that the
 * subagent tool can build child registries without an import cycle.
 */
import type { Tool } from './interface.ts';
import { readTool } from './read.ts';
import { writeTool } from './write.ts';
import { editTool } from './edit.ts';
import { multieditTool } from './multiedit.ts';
import { patchTool } from './patch.ts';
import { globTool } from './glob.ts';
import { grepTool } from './grep.ts';
import { shellTool } from './shell.ts';
import { webfetchTool } from './webfetch.ts';
import { websearchTool } from './websearch.ts';
import { questionTool } from './question.ts';
import { todoTool } from './todo.ts';
import { skillTool } from './skill.ts';
import { planTools } from './plan.ts';
import { jobTools } from './jobs.ts';
import { findToolsTool } from './find-tools.ts';

export const baseTools: Tool[] = [
  readTool,
  writeTool,
  editTool,
  multieditTool,
  patchTool,
  globTool,
  grepTool,
  shellTool,
  webfetchTool,
  websearchTool,
  questionTool,
  todoTool,
  skillTool,
  ...planTools,
  ...jobTools,
  findToolsTool,
];
