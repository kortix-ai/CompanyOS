'use client';

import { PaperclipIcon, PlusIcon } from '@phosphor-icons/react';

import { useTranslations } from '../../i18n';
import { Button } from '../../primitives/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../../primitives/dropdown-menu';
import Hint from '../../primitives/hint';
import { Kbd, KbdGroup } from '../../primitives/kbd';
import { IS_MAC } from './use-upload-shortcut';
import type { MentionCategoryId } from './menus/mention-categories';
import { MentionCategoryIcon, useMentionCategoryLabel } from './menus/mention-menu';

/**
 * The composer's `+`: upload files, or mention something by category.
 *
 * A category opens the same scoped `@` list as typing `@files:`, so the two
 * entry points cannot drift. The pick waits one tick before it types the
 * trigger: the closing menu hands focus back to this button first, and the
 * editor has to take it after that.
 */
/** A visible key cap: `Kbd` alone is bare muted text, which reads as a label in a menu row. */
const KEY_CAP = 'bg-muted h-5 w-auto min-w-5 rounded-sm px-1';

export function ComposerAttachMenu({
  categories,
  onAttachClick,
  onPickCategory,
}: {
  categories: readonly MentionCategoryId[];
  onAttachClick: () => void;
  onPickCategory: (id: MentionCategoryId) => void;
}) {
  const t = useTranslations('sessionUi.composerMenus');
  const label = useMentionCategoryLabel();

  return (
    <DropdownMenu>
      <Hint side="top" label={t('attachOrMention')}>
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label={t('attachOrMention')}
          >
            <PlusIcon className="size-4 shrink-0" />
          </Button>
        </DropdownMenuTrigger>
      </Hint>
      <DropdownMenuContent side="bottom" align="start" className="min-w-[12rem]">
        <DropdownMenuItem onSelect={onAttachClick}>
          <PaperclipIcon />
          {t('uploadFiles')}
          {/* The shortcut works anywhere in the composer: `use-upload-shortcut.ts`. */}
          <KbdGroup className="ml-auto gap-0.5">
            <Kbd className={KEY_CAP}>{IS_MAC ? '⌘' : 'Ctrl'}</Kbd>
            <Kbd className={KEY_CAP}>U</Kbd>
          </KbdGroup>
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        {categories.map((id) => (
          <DropdownMenuItem key={id} onSelect={() => window.setTimeout(() => onPickCategory(id), 0)}>
            <MentionCategoryIcon id={id} className="size-4" />
            {label(id)}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
