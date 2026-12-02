// khy-canary: KHY-20261102-353-CFRCD8VP
/** Backward-compatible renderer entry point for the shared display sanitizer. */
import {
  extractHumanUserText,
  sanitizeSessionTitle,
  stripModelOnlyControlText,
} from '../../shared/desktopDisplaySafety.ts'

export { extractHumanUserText, sanitizeSessionTitle }

export const stripSystemInjectBlocks = stripModelOnlyControlText

export function sanitizeUserContent(s: string): string {
  return stripSystemInjectBlocks(s)
}
