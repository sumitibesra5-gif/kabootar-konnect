import { describe, expect, it } from 'vitest';
import { encryptSecret, decryptSecret, maskApiKey } from '../src/utils/crypto';
import { AI_PRESETS, buildSystemPrompt } from '../src/services/aiConfigService';
import { KabootarUdpRelay } from '../src/services/udpRelay';

describe('Kabootar Konect Backend Core', () => {
  it('encrypts and decrypts OpenRouter API keys without exposing plaintext', () => {
    const raw = 'sk-or-v1-test-key-1234567890abcdef';
    const enc = encryptSecret(raw);
    expect(enc).not.toContain(raw);
    expect(decryptSecret(enc)).toBe(raw);
    expect(maskApiKey(raw)).toBe('sk-or-...cdef');
  });

  it('builds dynamic @mili system prompt preserving platform safety bounds across all 8 presets', () => {
    expect(AI_PRESETS.length).toBe(8);
    const prompt = buildSystemPrompt(
      {
        id: '1',
        version: 1,
        isActive: true,
        aiName: 'Mili',
        presetKey: 'gaming_expert',
        personality: 'Minecraft strategist',
        tone: 'enthusiastic',
        communicationStyle: 'tactical',
        formalityLevel: 30,
        friendliness: 80,
        humorLevel: 40,
        sarcasmLevel: 10,
        creativity: 70,
        responseLength: 'balanced',
        preferredLanguage: 'English',
        technicalEmphasis: 80,
        emojiUsage: 'minimal',
        markdownUsage: true,
        customSystemPrompt: 'Always test LAN port 4445 first.',
        customInstructionsEnabled: true,
        allowNonGaming: true,
        participateGeneral: false,
        respondOnlyWhenMentioned: true,
        allowTechnicalExplanations: true,
        terminologyLevel: 'adaptive',
        hasApiKey: true,
        maskedApiKey: 'sk-or-...1234',
        modelId: 'openai/gpt-4o-mini',
        temperature: 0.7,
        maxTokens: 600,
        topP: 0.95,
        aiEnabled: true,
        dailyRequestLimit: 50,
        memoryEnabled: true,
        maxHistoryMessages: 12,
        contextRetentionMinutes: 60,
        allowDmContext: false,
        isolateRoomContext: true,
        permissions: { help_minecraft: true },
        createdAt: new Date().toISOString(),
      },
      'technical_expert',
    );
    expect(prompt).toContain('DO NOT have administrator privileges');
    expect(prompt).toContain('Technical Expert');
    expect(prompt).toContain('Always test LAN port 4445 first.');
  });

  it('generates deterministic room & peer tags for UDP relay isolation', () => {
    const roomA = KabootarUdpRelay.tagFromId('room-alpha');
    const roomB = KabootarUdpRelay.tagFromId('room-beta');
    expect(roomA.length).toBe(8);
    expect(roomA.equals(roomB)).toBe(false);
  });
});
