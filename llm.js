/**
 * llm.js - the only file that knows we are talking to an LLM over HTTP.
 *
 * DevInsight AI uses the official OpenAI SDK. Groq exposes an OpenAI-compatible
 * endpoint, so the same SDK and the same function-calling code work against
 * either provider - only the base URL and model name differ, and both come from
 * the environment. Switching providers is a .env edit, not a code change.
 */

import OpenAI from 'openai';

const DEFAULT_BASE_URL = 'https://api.groq.com/openai/v1';
const DEFAULT_MODEL = 'llama-3.3-70b-versatile';

export const MODEL = process.env.OPENAI_MODEL || DEFAULT_MODEL;
export const BASE_URL = process.env.OPENAI_BASE_URL || DEFAULT_BASE_URL;

export function createClient() {
  const apiKey = process.env.OPENAI_API_KEY;

  if (!apiKey) {
    throw new Error(
      'OPENAI_API_KEY is not set. Copy .env.example to .env and add your key.\n' +
        'Free keys (no credit card): https://console.groq.com/keys'
    );
  }

  return new OpenAI({
    apiKey,
    baseURL: BASE_URL,
    // The SDK retries 429/5xx with exponential backoff for us. Free tiers are
    // rate limited, so this is the difference between a demo that survives and
    // one that dies mid-sentence.
    maxRetries: 3,
    timeout: 60_000,
  });
}

/**
 * One round-trip to the model. Returns the assistant message, which the caller
 * must push into the conversation *verbatim* before appending any tool results.
 */
export async function chat({ client, messages, tools, toolChoice = 'auto' }) {
  const response = await client.chat.completions.create({
    model: MODEL,
    messages,
    tools,
    tool_choice: toolChoice,
    // Debugging should be reproducible, not creative.
    temperature: 0.2,
    // One tool per turn. The agent is slightly slower but its reasoning trace
    // reads as a legible sequence - which is the entire point of the live demo.
    parallel_tool_calls: false,
  });

  return response.choices[0].message;
}
