export type AnimatedAvatarSize = 'xs' | 'sm' | 'md' | 'lg' | 'xl'

export const AVATAR_SIZE_PX: Record<AnimatedAvatarSize, number> = {
  xs: 24,
  sm: 32,
  md: 40,
  lg: 48,
  xl: 56,
}

export function sizeToPx(size: AnimatedAvatarSize | number): number {
  return typeof size === 'number' ? size : AVATAR_SIZE_PX[size]
}
