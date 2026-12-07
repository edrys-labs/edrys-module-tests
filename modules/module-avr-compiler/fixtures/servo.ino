// e2e:servo
#include <Servo.h>
Servo arm;
void setup() { arm.attach(9); }
void loop() { sweep(0); sweep(180); }
void sweep(int to) { arm.write(to); delay(500); }
