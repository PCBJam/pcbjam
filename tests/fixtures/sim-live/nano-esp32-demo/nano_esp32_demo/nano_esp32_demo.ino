// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Emergence Engineering
//
// The sketch of the live simulation's browser test with an Arduino Nano ESP32
// (tests/web/live-sim-esp32.spec.ts). An ordinary Arduino sketch, nothing in it knows that
// it runs in an emulator. The pins are the Uno demo's (../uno-demo):
//
//   D2   a button to ground, read with the chip's own pull-up, an interrupt on every change
//   D8   an LED: on while the button is held and 200 ms longer
//   D13  the board's LED as a heartbeat: it toggles every 250 ms
//
// On Serial (the board's USB port; built with Tools > USB Mode > "Debug mode (Hardware
// CDC)") it says "nano-esp32-demo: ready" once, and "nano-esp32-demo: presses <n>" after
// every press of the button.
//
// It answers letters typed on Serial:
//   a   what the converter measures on A0 and A7: "nano-esp32-demo: analog A0=<mV> A7=<mV>"
//   m   how much PSRAM the chip found: "nano-esp32-demo: psram <bytes>"
#include <Arduino.h>

static const uint8_t kButton = D2, kLed = D8, kBeat = LED_BUILTIN;
static volatile uint32_t gPresses = 0;
static volatile uint32_t gReleasedAt = 0;
static volatile bool gHeld = false;
static portMUX_TYPE gLock = portMUX_INITIALIZER_UNLOCKED;

static void IRAM_ATTR onButton() {
  const bool down = digitalRead(kButton) == LOW;
  portENTER_CRITICAL_ISR(&gLock);
  if (down && !gHeld) { gPresses++; digitalWrite(kLed, HIGH); }
  if (!down && gHeld) gReleasedAt = millis();
  gHeld = down;
  portEXIT_CRITICAL_ISR(&gLock);
}

void setup() {
  Serial.begin(115200);
  pinMode(kButton, INPUT_PULLUP);
  pinMode(kLed, OUTPUT);
  pinMode(kBeat, OUTPUT);
  attachInterrupt(digitalPinToInterrupt(kButton), onButton, CHANGE);
  Serial.println("nano-esp32-demo: ready");
}

void loop() {
  static uint32_t beatAt = 0;
  static uint32_t said = 0;
  const uint32_t now = millis();
  if (now - beatAt >= 250) { beatAt += 250; digitalWrite(kBeat, !digitalRead(kBeat)); }

  portENTER_CRITICAL(&gLock);
  if (!gHeld && millis() - gReleasedAt >= 200) digitalWrite(kLed, LOW);
  const uint32_t presses = gPresses;
  portEXIT_CRITICAL(&gLock);
  if (presses != said) { said = presses; Serial.printf("nano-esp32-demo: presses %lu\n", (unsigned long)presses); }

  if (Serial.available()) {
    const int letter = Serial.read();
    if (letter == 'a') Serial.printf("nano-esp32-demo: analog A0=%lu A7=%lu\n", (unsigned long)analogReadMilliVolts(A0), (unsigned long)analogReadMilliVolts(A7));
    if (letter == 'm') Serial.printf("nano-esp32-demo: psram %lu\n", (unsigned long)ESP.getPsramSize());
  }
  delay(1);
}
