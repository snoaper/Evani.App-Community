// Types for liveBannerDraw.mjs (plain JavaScript so the hidden banner page can load it as is).

import type { BannerTemplate, BannerAnimate, BannerCanvas } from './liveBanner'

export declare const C: Record<'pink' | 'blue' | 'lime' | 'orange' | 'violet' | 'yellow' | 'sky' | 'cream' | 'paper' | 'ink' | 'night' | 'night2' | 'nightInk' | 'shade', string>
export declare const FONTS: Record<'display' | 'body' | 'mono', string>
export declare const clamp: (x: number, a?: number, b?: number) => number
export declare const lerp: (a: number, b: number, k: number) => number
export declare const ease: Record<'linear' | 'out3' | 'out5' | 'in3' | 'inOut3' | 'inOut5', (x: number) => number>
export declare function spring(t: number, k?: number, c?: number): number

export declare const IN_PRESETS: readonly string[]
export declare const LOOP_PRESETS: readonly string[]
export declare const OUT_PRESETS: readonly string[]
export declare const EASES: readonly string[]
export declare const SLIDE_PX: number
export declare const IN_DEFAULT_S: number
export declare const OUT_DEFAULT_S: number
export declare const LOOP_DEFAULT_S: number

export interface BannerMotion {
  dx: number
  dy: number
  scale: number
  rotate: number
  opacity: number
  reveal: number | null
  typed: number | null
}
export declare function motionAt(anim: BannerAnimate | undefined, t: number, outT?: number | null): BannerMotion
export declare function timing(template: Pick<BannerTemplate, 'layers'>): { settle: number; loops: boolean; out: number }

export declare function fillText(text: string, texts: Record<string, string> | null | undefined, options: Record<string, string | number> | null | undefined): string
export declare function colourOf(v: unknown, options: Record<string, string | number> | null | undefined, fallback?: string): string

export interface BannerModel {
  template: BannerTemplate
  options: Record<string, string | number>
  images: Record<string, CanvasImageSource & { width: number; height: number; naturalWidth?: number; naturalHeight?: number }>
}
export interface BannerFrame {
  t: number
  texts: Record<string, string>
  width: number
  height: number
  dock?: string
  outT?: number | null
  alpha?: number
  clear?: boolean
}
type Ctx2D = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D
export declare function layoutText(ctx: Ctx2D, l: any, text: string): { size: number; lines: string[]; width: number; overflow: boolean }
export declare function placement(canvas: BannerCanvas, width: number, height: number, dock: string): { x: number; y: number; scale: number; w: number; h: number }
export declare function drawBanner(ctx: Ctx2D, model: BannerModel, f: BannerFrame): { x: number; y: number; scale: number; w: number; h: number }
export declare function meterShare(ref: unknown, model: Pick<BannerModel, 'template' | 'options'>): number
export declare function drawNotice(ctx: Ctx2D, text: string, p: { x: number; y: number; scale: number } | null, canvas: BannerCanvas): void
export declare function measureOverflows(ctx: Ctx2D, model: BannerModel, f: BannerFrame): { path: string; id: string | null; text: string; width: number; room: number; size: number; wanted: number }[]
export declare const LOGO_LETTERS: readonly (readonly [string, string])[]
