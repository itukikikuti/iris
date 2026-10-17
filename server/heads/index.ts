// 入っている頭の一覧
import type { HeadId } from '../../shared/types.ts';
import { claudeHead } from './claude.ts';
import { codexHead } from './codex.ts';
import type { Head } from './types.ts';

export const heads: Record<HeadId, Head> = { claude: claudeHead, codex: codexHead };
