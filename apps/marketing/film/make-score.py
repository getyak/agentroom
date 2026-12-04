"""Synthesize the film's original percussion and three-note signature as PCM."""

import math
import struct
import sys
from collections.abc import Iterable

RATE = 44100
DURATION = 14.8
TRACK = [0.0] * int(RATE * DURATION)


def add_tone(start: float, hz: float, length: float, volume: float, decay: float) -> None:
    first = round(start * RATE)
    last = min(len(TRACK), first + round(length * RATE))
    for index in range(first, last):
        time = (index - first) / RATE
        onset = min(1, time / 0.012)
        release = min(1, (last - index) / (RATE * 0.035))
        envelope = onset * release * math.exp(-decay * time)
        phase = math.tau * time * hz
        partials = math.sin(phase) + 0.21 * math.sin(phase * 2.005)
        TRACK[index] += volume * envelope * partials


def phrase(start: float, notes: Iterable[float], volume: float, step: float = 0.15) -> None:
    for index, hz in enumerate(notes):
        add_tone(start + index * step, hz, 0.65, volume, 4.6)


for start in [0.0, 3.25, 6.9, 9.08, 12.3]:
    add_tone(start, 74, 0.4, 0.14, 12)

for start in [2.5, 4.23, 5.62, 9.14, 10.72]:
    add_tone(start, 1046.5, 0.16, 0.11, 27)
    add_tone(start + 0.01, 2093, 0.08, 0.06, 34)

phrase(0.09, [392, 523.25, 659.25], 0.1)
phrase(4.48, [523.25, 659.25, 783.99], 0.09)
phrase(5.84, [587.33, 783.99], 0.09)
phrase(8.15, [392, 523.25], 0.09)
phrase(10.03, [523.25, 659.25, 783.99], 0.1)
phrase(12.31, [392, 523.25, 659.25], 0.13)
for note in (130.81, 196, 261.63, 329.63, 392):
    add_tone(12.57, note, 2.1, 0.047, 1.85)

PCM = bytearray(len(TRACK) * 2)
for i, sample in enumerate(TRACK):
    struct.pack_into("<h", PCM, i * 2, round(30100 * max(-1, min(1, sample))))
sys.stdout.buffer.write(PCM)
