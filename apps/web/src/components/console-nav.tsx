"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { ChevronDown, Command as CommandIcon, Menu, Search, Shield, X } from "lucide-react";
import { administration, workspace } from "@/lib/pages";

import { useAuth } from "@/components/admin-gate";
import { LanguageButton } from "@/components/argus-ui/language";
import { searchKeywords, useT } from "@/lib/i18n";
import { Brand } from "@/components/argus-ui/brand";
import { ThemeButton } from "@/components/argus-ui/theme-button";
import { CommandDialog, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "@/components/ui/command";
import { Dialog, DialogClose, DialogContent, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { ConsoleAccount } from "@/components/console-account";
import { cn } from "@/lib/utils";

const navStyle = "relative flex min-w-0 items-center gap-2 px-3 py-2.5 text-sm font-medium text-muted-foreground transition-colors hover:text-foreground aria-[current=page]:text-foreground [&_svg]:size-[17px]";
const activeStyle = "after:absolute after:inset-x-3 after:-bottom-px after:h-0.5 after:rounded-full after:bg-primary";

export function ConsoleNavigation() {
  const t = useT();
  const pathname = usePathname()?.replace(/\/$/, "");
  const router = useRouter();
  const { user } = useAuth();
  const [mobile, setMobile] = useState(false);
  const [search, setSearch] = useState(false);
  const groups = [{ label: "Workspace", items: workspace }];
  if (user?.isAdmin) groups.push({ label: "Administration", items: administration });
  const adminActive = administration.find((item) => item.href === pathname);

  useEffect(() => {
    const keyDown = (event: KeyboardEvent) => {
      if (event.key.toLowerCase() !== "k" || !(event.metaKey || event.ctrlKey) || event.altKey) return;
      if (document.querySelector('[role="dialog"],[role="alertdialog"]') && !search) return;
      event.preventDefault();
      setSearch((current) => !current);
    };
    window.addEventListener("keydown", keyDown);
    return () => window.removeEventListener("keydown", keyDown);
  }, [search]);

  return (
    <header className="relative z-20 border-b bg-background">
      <div className="mx-auto flex h-[4.25rem] w-full max-w-[100rem] items-center gap-4 px-5 md:px-8 lg:gap-4 xl:px-10 [@media(max-height:560px)]:h-12">
        <Link href="/dashboard" prefetch={false} aria-label={t("Argus home")} className="inline-flex"><Brand /></Link>
        <div className="hidden h-6 w-px bg-border lg:block" />
        <nav aria-label={t("Console")} className="hidden h-full min-w-0 lg:flex xl:gap-1">
          {workspace.map(({ label, href, icon: Icon }) => (
            <Link key={href} href={href} prefetch={false} aria-current={href === pathname ? "page" : undefined}
              className={cn(navStyle, href === pathname && activeStyle)}>
              <Icon aria-hidden className={cn("hidden 2xl:block", href === pathname && "text-highlight")} />{t(label)}
            </Link>
          ))}
          {user?.isAdmin && <DropdownMenu>
            <DropdownMenuTrigger className={cn(navStyle, adminActive && "text-foreground", adminActive && activeStyle)}>
              <Shield aria-hidden className={cn("hidden 2xl:block", adminActive && "text-highlight")} />
              {t("Admin")} <ChevronDown aria-hidden className="size-3.5!" />
            </DropdownMenuTrigger>
            <DropdownMenuContent className="app-menu w-52" align="start">
              {administration.map(({ label, href, icon: Icon }) => (
                <DropdownMenuItem key={href} asChild>
                  <Link href={href} prefetch={false} aria-current={href === pathname ? "page" : undefined}
                    className="aria-[current=page]:bg-primary/10 aria-[current=page]:text-highlight"><Icon aria-hidden />{t(label)}</Link>
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>}
        </nav>
        <div className="ml-auto flex items-center gap-1 lg:gap-2">
          <button type="button" onClick={() => setSearch(true)} aria-label={t("Search pages")} aria-keyshortcuts="Control+k Meta+k"
            className="flex h-9 items-center gap-2 rounded-lg px-2 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground xl:border xl:bg-canvas">
            <Search aria-hidden className="size-[17px]" />
            <span className="mr-3 hidden text-[13px] xl:inline">{t("Search")}</span>
            <kbd aria-hidden="true" className="hidden items-center gap-0.5 font-mono text-xs after:content-[attr(data-key)] xl:inline-flex" data-key="K"><CommandIcon className="size-3" /></kbd>
          </button>
          <LanguageButton />
          <div className="hidden items-center gap-2 lg:flex">
            <ThemeButton />
            <ConsoleAccount compact />
          </div>
          <Dialog open={mobile} onOpenChange={setMobile}>
            <DialogTrigger className="action-icon lg:hidden" aria-label={t("Open navigation")}><Menu /></DialogTrigger>
            <DialogContent aria-describedby={undefined} showCloseButton={false}
              className="max-h-[calc(100dvh-1.5rem)] grid-rows-[auto_minmax(0,1fr)_auto] overflow-hidden p-5">
              <div className="flex items-center justify-between">
                <DialogTitle>{t("Navigation")}</DialogTitle>
                <div className="flex gap-1"><ThemeButton /><DialogClose className="action-icon" aria-label={t("Close")}><X /></DialogClose></div>
              </div>
              <nav aria-label={t("Console")} className="grid min-h-0 gap-4 overflow-y-auto overscroll-contain p-1">
                {groups.map((group) => <div key={group.label}>
                  <p className="kicker mb-2 px-3">{t(group.label)}</p>
                  {group.items.map(({ label, href, icon: Icon }) => <Link key={href} href={href} prefetch={false}
                    aria-current={href === pathname ? "page" : undefined} onClick={() => setMobile(false)}
                    className={cn(navStyle, "gap-3 rounded-lg aria-[current=page]:bg-primary/10 aria-[current=page]:text-highlight")}>
                    <Icon aria-hidden />{t(label)}
                  </Link>)}
                </div>)}
              </nav>
              <ConsoleAccount />
            </DialogContent>
          </Dialog>
        </div>
        <CommandDialog open={search} onOpenChange={setSearch} title={t("Search pages")} description={t("Find a workspace or administration page.")} showCloseButton={false}>
          <CommandInput className="pr-10" placeholder={t("Go to page…")} aria-label={t("Search pages")} />
          <DialogClose className="action-icon absolute top-2 right-2" aria-label={t("Close")}><X /></DialogClose>
          <CommandList>
            <CommandEmpty>{t("No matching pages")}</CommandEmpty>
            {groups.map((group) => <CommandGroup key={group.label} heading={t(group.label)}>
              {group.items.map(({ href, label, icon: Icon }) => <CommandItem key={href} value={href} keywords={searchKeywords(label)}
                onSelect={() => { setSearch(false); router.push(href); }}>
                <Icon aria-hidden />{t(label)}
              </CommandItem>)}
            </CommandGroup>)}
          </CommandList>
        </CommandDialog>
      </div>
    </header>
  );
}
