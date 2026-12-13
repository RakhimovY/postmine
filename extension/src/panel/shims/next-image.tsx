// Panel bundle only (build.mjs aliases next/image here): the panel has no Next image optimiser, so the source URL is the plain <img>.
import type { CSSProperties, ReactEventHandler } from 'react';

interface ImageProps {
  src: string;
  alt: string;
  width?: number;
  height?: number;
  className?: string;
  style?: CSSProperties;
  onError?: ReactEventHandler<HTMLImageElement>;
}

export default function Image({ src, alt, width, height, className, style, onError }: ImageProps) {
  return <img src={src} alt={alt} width={width} height={height} className={className} style={style} onError={onError} />;
}
