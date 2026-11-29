import { useState } from "react";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger } from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";

type Gap = { name: string; required: boolean };

/** "Create N missing" for one Linear team or GitHub repository: always the required statuses and labels, the optional ones only if ticked. */
export function CreateMissing({ title, adds, missing, onCreate }: { title: string; adds: string; missing: Gap[]; onCreate: (includeOptional: boolean) => void }) {
  const [optional, setOptional] = useState(false);
  const required = missing.filter((m) => m.required).map((m) => m.name);
  const extra = missing.filter((m) => !m.required).map((m) => m.name);
  return (
    <AlertDialog onOpenChange={() => setOptional(false)}><AlertDialogTrigger asChild><Button size="sm" variant="outline">Create {missing.length} missing</Button></AlertDialogTrigger>
      <AlertDialogContent><AlertDialogHeader><AlertDialogTitle>{title}</AlertDialogTitle>
        <AlertDialogDescription>{required.length ? `${adds} (it never edits or deletes anything): ${required.join(", ")}.` : "Everything the factory needs is already there."}</AlertDialogDescription></AlertDialogHeader>
        {extra.length ? <label className="flex items-start gap-2 text-sm"><input type="checkbox" className="mt-1" checked={optional} onChange={(e) => setOptional(e.target.checked)} /><span>Also create the optional ones<span className="block text-xs text-muted-foreground">{extra.join(", ")}</span></span></label> : null}
        <AlertDialogFooter><AlertDialogCancel>Not now</AlertDialogCancel><AlertDialogAction disabled={!required.length && !optional} onClick={() => onCreate(optional)}>Create them</AlertDialogAction></AlertDialogFooter></AlertDialogContent></AlertDialog>
  );
}
