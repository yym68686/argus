import Image from "next/image";
import orbit from "@/app/orbit.webp";
import { OrbitingCircles } from "@/components/magicui/orbiting-circles";

export function OrbitArt({ compact = false }: { compact?: boolean }) {
  return (
    <div aria-hidden="true" className="orbit-art" data-compact={compact}>
      <Image src={orbit} alt="" unoptimized priority={!compact} />
      <div className="orbits">
        <div className="orbit-line">
          <OrbitingCircles radius={130} iconSize={8} duration={74} path={false}>
            <i /><i />
          </OrbitingCircles>
        </div>
        <div className="orbit-line orbit-outer">
          <OrbitingCircles radius={158} iconSize={6} duration={98} path={false} reverse>
            <i /><i /><i />
          </OrbitingCircles>
        </div>
      </div>
    </div>
  );
}
