import { createAvatar } from '@dicebear/core';
import * as bottts from '@dicebear/bottts';

export const portraitColors = { blue: '#527fce', violet: '#9272c4', orange: '#c9833e', teal: '#388d83', rose: '#bf6f91' };

export function robotPortrait(config) {
  return createAvatar(bottts, {
    seed: config.seed, size: 128, backgroundColor: ['transparent'], baseColor: [portraitColors[config.palette].slice(1)],
    eyes: [config.eyes], mouth: [config.mouth], top: [config.top], topProbability: 100, sidesProbability: 65, textureProbability: 0,
  });
}
