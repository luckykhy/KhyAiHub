// khy-canary: Khy-20261223-DESKTOP-TOOL-CARD-MESSAGE
import type { DesktopTimelineItem } from '../../../shared/desktopTranscript'
import { TimelineToolCard } from './TimelineView'

/**
 * A tool call is its own message row (separate from the assistant text
 * segments around it), so the conversation reads as:
 *   assistant text → standalone tool card → assistant text → tool card → answer.
 */
export function ToolCardMessage({ item }: { item: DesktopTimelineItem }) {
  return (
    <div className="group px-5 py-2 animate-fade-in" data-testid="desktop-tool-card-message">
      <div className="pl-10 pr-1">
        <TimelineToolCard item={item} />
      </div>
    </div>
  )
}

export default ToolCardMessage
