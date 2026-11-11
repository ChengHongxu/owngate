// Composition of reviewed browser conversation adapters. No platform branches in domain services.
import { sendChatGPT } from './chatgpt.js';
export const conversationAdapters = new Map([['chatgpt', sendChatGPT]]);
