'use client';

import { listProjectAccess, type Artifact, type ArtifactVisibility } from '@kortix/sdk';
import { contract, qk, useArtifact, useArtifactMutations, useFeatureFlag } from '@kortix/sdk/react';
import { AccessRow } from '@kortix/ui/access';
import { ShareOption, SubjectPicker } from '@kortix/ui/access/sharing-picker';
import { Button } from '@kortix/ui/button';
import { Input } from '@kortix/ui/input';
import { Label } from '@kortix/ui/label';
import Loading from '@kortix/ui/loading';
import { Modal, ModalBody, ModalContent, ModalDescription, ModalFooter, ModalHeader, ModalTitle } from '@kortix/ui/modal';
import { RadioGroup } from '@kortix/ui/radio-group';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@kortix/ui/select';
import { errorToast, successToast } from '@kortix/ui/toast';
import { PROJECT_ACTIONS, useProjectCan } from '@kortix/ui/workspace';
import { Copy } from '@kortix/ui/icons';
import { UserAvatar } from '@kortix/ui/user-avatar';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';

import { useTranslations } from '@/i18n/use-translations';

const MODES: ArtifactVisibility[] = ['private', 'project', 'public'];
type Access = 'view' | 'edit';
const ACCESS: Access[] = ['view', 'edit'];

/** Who may open an artifact: only the people added, the whole project, or anyone with the link. */
export function ShareArtifactDialog({
  projectId,
  artifact,
  open,
  onOpenChange,
}: {
  projectId: string;
  artifact: Artifact;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const t = useTranslations('artifacts');
  const { update } = useArtifactMutations(projectId);
  // Focus goes back to the Share button only when the keyboard closed the dialog (Esc, Enter): there
  // it shows its focus ring. After a click (Cancel, ✕, Save, outside) focus stays off the button: the
  // returned focus kept a ring on it and opened its tooltip, as no click had asked for either.
  const byPointer = useRef(false);
  useEffect(() => {
    const pointer = () => {
      byPointer.current = true;
    };
    const key = () => {
      byPointer.current = false;
    };
    document.addEventListener('pointerdown', pointer, true);
    document.addEventListener('keydown', key, true);
    return () => {
      document.removeEventListener('pointerdown', pointer, true);
      document.removeEventListener('keydown', key, true);
    };
  }, []);
  // A public link needs project.artifact.public; one already public stays listed so it can be turned off.
  const canPublic = useProjectCan(projectId, PROJECT_ACTIONS.PROJECT_ARTIFACT_PUBLIC).allowed === true;
  const modes = MODES.filter((value) => value !== 'public' || canPublic || artifact.visibility === 'public');
  const [mode, setMode] = useState<ArtifactVisibility>(artifact.visibility);
  const [people, setPeople] = useState<string[]>(artifact.shared_with_user_ids);
  // Can view / Can edit per person is part of `artifact_feature_flag`. The API also refuses a new
  // editor from anyone without write access to the path in Files: the choice shows only for them
  // (a list item has no `can_edit_files`: read the detail while the dialog is open).
  const editorsOn = useFeatureFlag(projectId, 'artifact_feature_flag').enabled === true;
  const own = (artifact as Artifact & { can_edit_files?: boolean }).can_edit_files;
  const detail = useArtifact(projectId, editorsOn && open && own === undefined ? artifact.artifact_id : null);
  const canGrantEdit = editorsOn && (own ?? detail.data?.can_edit_files) === true;
  // Of the people added, who may also edit (an older API sends no list: none).
  const savedEditors = artifact.edit_user_ids ?? [];
  const [editors, setEditors] = useState<string[]>(savedEditors);
  // An editor whose granter lost write in Files cannot edit: they show as Can view. Choosing Can
  // edit again sends them, and the API records the person who saves as their granter.
  const lapsed = (artifact as Artifact & { lapsed_edit_user_ids?: string[] }).lapsed_edit_user_ids ?? detail.data?.lapsed_edit_user_ids ?? [];
  const [regranted, setRegranted] = useState<string[]>([]);
  const activeEditors = editors.filter((id) => !lapsed.includes(id) || regranted.includes(id));
  const keptEditors = activeEditors.filter((id) => people.includes(id));
  const sameIds = (a: readonly string[], b: readonly string[]) => [...a].sort().join() === [...b].sort().join();
  const changed =
    mode !== artifact.visibility ||
    !sameIds(people, artifact.shared_with_user_ids) ||
    (canGrantEdit && !sameIds(keptEditors, savedEditors.filter((id) => !lapsed.includes(id))));
  // The names of the people added: the same project roster the picker reads.
  const roster = useQuery({
    queryKey: qk.project.access(projectId),
    queryFn: () => listProjectAccess(projectId),
    enabled: open && mode === 'private' && people.length > 0,
    ...contract('inventory'),
  });
  const personOf = (id: string) => roster.data?.members.find((m) => m.user_id === id);
  const setAccess = (id: string, access: Access) => {
    const without = (now: string[]) => now.filter((x) => x !== id);
    setEditors((now) => (access === 'edit' ? [...without(now), id] : without(now)));
    setRegranted((now) => (access === 'edit' ? [...without(now), id] : without(now)));
  };
  const link = artifact.visibility === 'public' && mode === 'public' ? artifact.public_url : artifact.web_url;

  const copy = async () => {
    if (!link) return;
    // The browser can refuse the clipboard (no permission, an insecure origin): say so.
    try {
      await navigator.clipboard.writeText(link);
      successToast(t('linkCopied'));
    } catch {
      errorToast(t('linkCopyFailed'));
    }
  };

  const save = async () => {
    try {
      await update.mutateAsync({
        artifactId: artifact.artifact_id,
        visibility: mode,
        shared_with_user_ids: mode === 'private' ? people : [],
        // Without the choice the field is not sent: the API keeps the editors still shared with.
        ...(canGrantEdit ? { edit_user_ids: mode === 'private' ? keptEditors : [] } : {}),
      });
    } catch {
      // The API client toasts the error; the dialog stays open with the choice.
      return;
    }
    successToast(t('shareSaved'));
    onOpenChange(false);
  };
  // Only Private keeps a list of people: another mode saved drops the ones added.
  const dropsPeople = mode !== 'private' && people.length > 0;

  return (
    <Modal open={open} onOpenChange={(value) => !update.isPending && onOpenChange(value)}>
      <ModalContent
        className="lg:max-w-md"
        onCloseAutoFocus={(e) => {
          if (byPointer.current) e.preventDefault();
        }}
      >
        <ModalHeader>
          <ModalTitle>{t('shareTitle', { title: artifact.title })}</ModalTitle>
          <ModalDescription>{t('shareHint')}</ModalDescription>
        </ModalHeader>
        <ModalBody className="max-h-[65vh] space-y-4 overflow-y-auto">
          <div className="space-y-2">
            <Label>{t('generalAccess')}</Label>
            <RadioGroup value={mode} onValueChange={(v) => setMode(v as ArtifactVisibility)} className="space-y-2">
              {modes.map((value) => (
                <ShareOption key={value} value={value} label={t(`visibility.${value}`)} desc={t(`visibilityHint.${value}`)} />
              ))}
            </RadioGroup>
            {dropsPeople ? (
              <p className="text-muted-foreground text-xs">
                {t('shareDropsPeople', { count: people.length })}
              </p>
            ) : null}
          </div>
          {mode === 'private' ? (
            <div className="space-y-2">
              <Label>{t('people')}</Label>
              <SubjectPicker
                projectId={projectId}
                kinds={['member']}
                memberIds={people}
                groupIds={[]}
                excludeUserIds={[artifact.created_by.user_id]}
                onChange={(members) => setPeople(members)}
              />
              {people.length > 0 ? (
                <ul className="space-y-2" data-testid="artifact-share-people">
                  {people.map((id) => {
                    const person = personOf(id);
                    const name = person?.name || person?.email || id;
                    return (
                      <AccessRow
                        key={id}
                        leading={<UserAvatar name={name} email={person?.email ?? id} avatarUrl={person?.avatar_url} colorKey={id} size="md" />}
                        title={name}
                        meta={person?.name && person.email ? person.email : undefined}
                        trailing={
                          canGrantEdit ? (
                          <Select value={activeEditors.includes(id) ? 'edit' : 'view'} onValueChange={(v) => setAccess(id, v as Access)} disabled={update.isPending}>
                            <SelectTrigger size="md" className="w-auto min-w-28 shrink-0" aria-label={t('accessFor', { name })}>
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              {ACCESS.map((a) => (
                                <SelectItem key={a} value={a}>
                                  {t(`access.${a}`)}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                          ) : undefined
                        }
                      />
                    );
                  })}
                </ul>
              ) : null}
            </div>
          ) : null}
          <div className="space-y-2">
            <Label>{mode === 'public' && artifact.visibility === 'public' ? t('publicLink') : t('appLink')}</Label>
            <div className="flex gap-2">
              <Input readOnly value={link ?? ''} className="h-8 font-mono text-xs" onFocus={(e) => e.currentTarget.select()} />
              <Button variant="outline" onClick={copy} disabled={!link}>
                <Copy /> {t('copyLink')}
              </Button>
            </div>
            {mode === 'public' && artifact.visibility !== 'public' ? <p className="text-muted-foreground text-xs">{t('publicAfterSave')}</p> : null}
          </div>
        </ModalBody>
        <ModalFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={update.isPending}>
            {t('cancel')}
          </Button>
          <Button onClick={save} disabled={!changed || update.isPending} aria-busy={update.isPending}>
            {update.isPending ? <Loading className="size-4 shrink-0" /> : null}
            {t('save')}
          </Button>
        </ModalFooter>
      </ModalContent>
    </Modal>
  );
}
