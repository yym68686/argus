import Link from "next/link";
import { ArrowLeft } from "lucide-react";
import { GridPattern } from "@/components/magicui/grid-pattern";
import { Brand } from "@/components/argus-ui/brand";

export default function NotFound() {
  return (
    <main id="argus-main" tabIndex={-1} className="relative isolate grid min-h-dvh justify-items-center content-center gap-5 overflow-hidden px-6 text-center">
      <GridPattern width={40} height={40} className="-z-10 stroke-muted-foreground/15 mask-radial-from-20% mask-radial-to-65%" />
      <Brand />
      <h1 className="mt-3 text-4xl font-semibold tracking-tight">Page not found</h1>
      <p className="text-muted-foreground">This address doesn’t match a page in Argus.</p>
      <Link className="text-action" href="/dashboard" prefetch={false}><ArrowLeft className="size-4" />Back to dashboard</Link>
    </main>
  );
}
