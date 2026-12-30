/**
 * tool-images — images from tools, for APIs whose tool results carry only text.
 *
 * Chat-completions style APIs accept images only in user messages, so images a tool
 * returned (a screenshot it read, an MCP server's picture) follow the results in one.
 */
import type { FilePart, ImagePart, Message, Part } from '../core/types.ts';

type Attachment = ImagePart | FilePart;

function isImage(part: Attachment): part is ImagePart {
  return part.type === 'image' && part.data !== undefined;
}

/** Move images out of tool results. Without vision, say that they are not shown. */
export function liftToolImages(messages: Message[], vision: boolean): Message[] {
  const out: Message[] = [];
  for (const message of messages) {
    if (!message.parts.some((p) => p.type === 'tool_result' && (p.output.attachments?.length ?? 0) > 0)) {
      out.push(message);
      continue;
    }
    const images: ImagePart[] = [];
    const parts = message.parts.map((part): Part => {
      if (part.type !== 'tool_result' || !part.output.attachments?.length) return part;
      const shown = vision ? part.output.attachments.filter(isImage) : [];
      images.push(...shown);
      const hidden = part.output.attachments.length - shown.length;
      const note = hidden > 0 ? '\n[attachment not shown: this model cannot read it directly]' : '\n[image follows]';
      return { ...part, output: { ...part.output, text: part.output.text + note } };
    });
    out.push({ ...message, parts });
    if (images.length > 0) out.push({ ...message, id: `${message.id}_images`, role: 'user', parts: images });
  }
  return out;
}
