declare module "canvas-confetti" {
  interface ConfettiOptions {
    particleCount?: number;
    spread?: number;
    ticks?: number;
    zIndex?: number;
    startVelocity?: number;
    origin?: {
      x?: number;
      y?: number;
    };
  }

  function confetti(options?: ConfettiOptions): Promise<null> | null;

  export default confetti;
}
