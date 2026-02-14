import { 
  LanguageModelV1, 
  LanguageModelV1StreamPart 
} from '@ai-sdk/provider';
import { spawn } from 'child_process';
import { Readable } from 'stream';

export interface CursorOptions {
  /** 
   * Path to cursor-agent. Defaults to 'cursor-agent' (searched in PATH).
   */
  command?: string;
  /** 
   * Workspace path for cursor-agent.
   */
  workspace?: string;
}

/**
 * Tracks accumulated text to compute deltas, matching opencode-cursor behavior.
 */
class DeltaTracker {
  private lastText = "";
  private lastThinking = "";

  nextText(current: string): string {
    const delta = this.diff(this.lastText, current);
    this.lastText = current;
    return delta;
  }

  nextThinking(current: string): string {
    const delta = this.diff(this.lastThinking, current);
    this.lastThinking = current;
    return delta;
  }

  private diff(previous: string, current: string): string {
    if (!previous) return current;
    if (current.startsWith(previous)) return current.slice(previous.length);
    return current;
  }
}

/**
 * Builds a prompt string compatible with cursor-agent from Vercel AI SDK messages.
 */
function buildCursorPrompt(messages: any[], tools: any[]): string {
  const lines: string[] = [];

  if (tools && tools.length > 0) {
    const toolDescs = tools.map((t: any) => {
      const fn = t.function || t;
      return `- ${fn.name}: ${fn.description || ''}\n  Parameters: ${JSON.stringify(fn.parameters || {})}`;
    }).join('\n');
    lines.push(`SYSTEM: You have access to the following tools:\n${toolDescs}`);
  }

  for (const message of messages) {
    const role = message.role.toUpperCase();
    let content = '';
    
    if (Array.isArray(message.content)) {
      content = message.content
        .filter((c: any) => c.type === 'text')
        .map((c: any) => c.text)
        .join('\n');
    } else {
      content = message.content || '';
    }
    
    if (message.role === 'tool') {
      const callId = message.toolCallId || 'unknown';
      // Match opencode-cursor: include call_id in TOOL_RESULT
      lines.push(`TOOL_RESULT (call_id: ${callId}): ${content}`);
    } else if (message.role === 'assistant' && message.toolCalls) {
      const tcs = message.toolCalls.map((tc: any) => 
        `tool_call(id: ${tc.toolCallId}, name: ${tc.toolName}, args: ${JSON.stringify(tc.args)})`
      ).join('\n');
      lines.push(`ASSISTANT: ${content ? content + '\n' : ''}${tcs}`);
    } else {
      lines.push(`${role}: ${content}`);
    }
  }

  return lines.join('\n\n');
}

export class CursorLanguageModel implements LanguageModelV1 {
  readonly specificationVersion = 'v1';
  readonly defaultObjectGenerationMode = undefined;

  constructor(
    readonly modelId: string,
    private options: CursorOptions = {}
  ) {}

  get provider() { return 'cursor'; }

  async doGenerate(options: any): Promise<any> {
    throw new Error('doGenerate not implemented, please use streamText');
  }

  async doStream(options: any): Promise<{
    stream: ReadableStream<LanguageModelV1StreamPart>;
    rawCall: { rawPrompt: string; rawSettings: any };
  }> {
    const prompt = buildCursorPrompt(options.prompt, options.tools || []);
    const cmd = this.options.command || 'cursor-agent';
    const workspace = this.options.workspace || process.cwd();

    const args = [
      '--print',
      '--output-format', 'stream-json',
      '--stream-partial-output', // Note: opencode-cursor relies on this flag
      '--workspace', workspace,
      '--model', this.modelId,
    ];

    const child = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    child.stdin.write(prompt);
    child.stdin.end();

    const stream = new ReadableStream<LanguageModelV1StreamPart>({
      async start(controller) {
        const reader = Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>;
        const decoder = new TextDecoder();
        let buffer = '';
        const deltaTracker = new DeltaTracker();

        try {
          for await (const chunk of reader as any) {
            buffer += decoder.decode(chunk, { stream: true });
            const lines = buffer.split('\n');
            buffer = lines.pop() || '';

            for (const line of lines) {
              if (!line.trim()) continue;
              try {
                const event = JSON.parse(line);
                
                // Handle text and thinking with DeltaTracker logic (opencode-cursor behavior)
                if (event.type === 'assistant' || event.type === 'thinking') {
                  const isThinking = event.type === 'thinking';
                  const rawText = isThinking ? event.text : 
                    event.message?.content?.find((c: any) => c.type === 'text')?.text;
                  
                  if (rawText) {
                    const delta = isThinking 
                      ? deltaTracker.nextThinking(rawText)
                      : deltaTracker.nextText(rawText);
                      
                    if (delta) {
                      // Vercel AI SDK doesn't strictly separate "thinking" in the main stream yet (often experimental)
                      // mapping thinking to text-delta for visibility, or could use a custom part if supported.
                      // For strict compatibility with opencode-cursor which sends "reasoning_content", 
                      // we map it to text-delta here to ensure it's seen.
                      controller.enqueue({ type: 'text-delta', textDelta: delta });
                    }
                  }
                } 
                
                // Handle tool calls (opencode-cursor logic: inferToolName + args extraction)
                if (event.type === 'tool_call') {
                  const callId = event.call_id || Math.random().toString(36).substring(2, 11);
                  // inferToolName logic
                  let toolName = 'unknown';
                  const keys = Object.keys(event.tool_call || {});
                  if (keys.length > 0) {
                    const key = keys[0];
                    toolName = key.endsWith('ToolCall') ? key.slice(0, -8) : key;
                    // Lowercase first char
                    toolName = toolName.charAt(0).toLowerCase() + toolName.slice(1);
                    
                    const args = event.tool_call[key]?.args || {};
                    
                    controller.enqueue({
                      type: 'tool-call',
                      toolCallId: callId,
                      toolName: toolName,
                      args: args
                    });
                  }
                }
              } catch (e) {
                // Ignore parse errors for partial lines
              }
            }
          }
        } finally {
          controller.enqueue({ 
            type: 'finish', 
            finishReason: 'stop', 
            usage: { promptTokens: 0, completionTokens: 0 } 
          });
          controller.close();
        }
      }
    });

    return {
      stream,
      rawCall: { rawPrompt: prompt, rawSettings: options },
    };
  }
}

export function createCursor(options: CursorOptions = {}) {
  return (modelId: string) => new CursorLanguageModel(modelId, options);
}
