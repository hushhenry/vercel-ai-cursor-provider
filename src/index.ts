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
      lines.push(`TOOL_RESULT (call_id: ${message.toolCallId}): ${content}`);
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
      '--stream-partial-output',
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

        try {
          for await (const chunk of reader as any) {
            buffer += decoder.decode(chunk, { stream: true });
            const lines = buffer.split('\n');
            buffer = lines.pop() || '';

            for (const line of lines) {
              if (!line.trim()) continue;
              try {
                const event = JSON.parse(line);
                
                if (event.type === 'assistant' || event.type === 'thinking') {
                  const text = event.type === 'thinking' ? event.text : 
                    event.message?.content?.find((c: any) => c.type === 'text')?.text;
                  
                  if (text) {
                    controller.enqueue({ type: 'text-delta', textDelta: text });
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
