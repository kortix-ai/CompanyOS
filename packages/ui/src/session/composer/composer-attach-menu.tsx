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
            size="icon-base"
            aria-label={t('attachOrMention')}
            // `hit-area-3`: the ghost chip clears the 44px tap floor only with
            // the shared pseudo-element extension.
            className="text-muted-foreground hit-area-3 rounded-lg"
          >
            <PlusIcon className="size-4 shrink-0" />
          </Button>
        </DropdownMenuTrigger>
      </Hint>
      <DropdownMenuContent side="top" align="start" className="min-w-[12rem]">
        <DropdownMenuItem onSelect={onAttachClick}>
          <PaperclipIcon />
          {t('uploadFiles')}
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
