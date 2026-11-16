'use client';

import {
  Dispatch,
  FC,
  SetStateAction,
  createElement,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState
} from 'react';
import { EditorView } from '@codemirror/view';
import { undo, redo, undoDepth, redoDepth } from '@codemirror/commands';
import { useUserClient } from '@smart-signer/lib/auth/use-user-client';
import { useSessionIdentity } from '@/blog/features/layouts/server-session';
import { toast } from '@ui/components/hooks/use-toast';
import { ToastAction } from '@ui/components/toast';
import imageUserBlocklist from '@ui/config/lists/image-user-blocklist';
import { cn } from '@ui/lib/utils';
import { Icons } from '@ui/components/icons';
import { useSignerContext } from '@smart-signer/components/signer-provider';
import { CircleSpinner } from 'react-spinners-kit';
import { useTranslation } from '@/blog/i18n/client';
import { useStorageWithTTL } from '@ui/hooks/useStorageWithTTL';
import { StorageTTL } from '@ui/lib/storage-with-ttl';
import { onBatchImageUpload, onImageDrop, onImagePaste, onImageUpload } from './lib/utils';
import type { BatchFileItem, ProcessingOptions } from './lib/image-processing-types';
import { convertHiveUrlsInText, parseHiveBlogUrl } from './lib/hive-url-converter';
import { getToolbarButtons } from './lib/toolbar-config';
import { useCodemirror } from './hooks/use-codemirror';
import EditorToolbar from './EditorToolbar';

interface MdEditorProps {
  onChange: (value: string) => void;
  persistedValue: string;
  placeholder?: string;
  /** Persistent accessible name for the editor -- see `use-codemirror.ts`'s
   *  `ariaLabel` doc comment. Required so no call site can ship unnamed. */
  ariaLabel: string;
  windowheight: number;
}

const MdEditor: FC<MdEditorProps> = ({ onChange, persistedValue = '', placeholder, ariaLabel, windowheight }) => {
  const { t } = useTranslation('common_blog');
  const { user } = useUserClient();
  /**
   * ★ SAME RACE, A DIFFERENT GATE (2026-08-12, G2). `imageUserBlocklist.includes(user.username)`
   * used raw `user.username`, which is '' during SSR and stays '' on the client until
   * `/api/users/me` returns — so for a genuinely blocked user, `isBlockedUser` read false for
   * that whole window, which does not just mis-render (file input shown, drag handlers
   * attached): `handlePaste`/`dropHandler` below gate the ACTUAL upload call on the same flag,
   * so a blocked user could paste or drop an image and have it uploaded before the block ever
   * took effect. `identity.username` is seeded from the session cookie the server already
   * read, so the blocklist check is correct on the very first render. The upload calls
   * themselves keep passing raw `user.username` (unchanged) — same reasoning as the paste
   * handler's existing `user.username`-not-`signer.username` note just below: they run only on
   * a real user interaction, well after identity has resolved.
   */
  const identity = useSessionIdentity();
  const { signer } = useSignerContext();
  const containerRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const [isDrag, setIsDrag] = useState(false);
  const [isUploading, setIsUploading] = useState(false);
  const [insertImg, setInsertImg] = useState('');
  const [convertHiveLinks, setConvertHiveLinks] = useStorageWithTTL<boolean>(
    'convert-hive-links',
    true,
    StorageTTL.PERMANENT
  );
  const [optimizeImages, setOptimizeImages] = useStorageWithTTL<boolean>(
    'optimize-images',
    true,
    StorageTTL.PERMANENT
  );
  const [uploadQueue, setUploadQueue] = useState<BatchFileItem[]>([]);

  const processingOptions: ProcessingOptions = useMemo(
    () => ({ optimize: optimizeImages }),
    [optimizeImages]
  );

  // Track whether content changes are internal (from editor typing) to avoid sync loops
  const isInternalChangeRef = useRef(false);
  const lastInputTimeRef = useRef(0);

  // Refs so paste handler closure always sees latest values
  const convertHiveLinksRef = useRef(convertHiveLinks);
  useEffect(() => {
    convertHiveLinksRef.current = convertHiveLinks;
  }, [convertHiveLinks]);

  const processingOptionsRef = useRef(processingOptions);
  useEffect(() => {
    processingOptionsRef.current = processingOptions;
  }, [processingOptions]);

  // Undo/redo availability for the toolbar buttons. Recomputed from the
  // CodeMirror history on every doc change -- see `handleEditorChange` below.
  const [canUndo, setCanUndo] = useState(false);
  const [canRedo, setCanRedo] = useState(false);

  // Stable ref for the editor's doc-change handler. Wired to `handleEditorChange`
  // (defined once the view exists) in an effect below; initialised to the parent
  // onChange so it is never a dangling call before that effect runs.
  const onChangeRef = useRef<(value: string) => void>(onChange);

  // Adapter to bridge CodeMirror dispatch with React setState-style callbacks (used for undo)
  const setMarkdownAdapter: Dispatch<SetStateAction<string>> = useCallback((action) => {
    const view = viewRef.current;
    if (!view) return;
    const current = view.state.doc.toString();
    const newValue = typeof action === 'function' ? action(current) : action;
    if (newValue === current) return;
    isInternalChangeRef.current = true;
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: newValue }
    });
  }, []);

  // Direct CodeMirror insertion that preserves cursor position after the inserted text
  const insertTextAtPosition = useCallback((text: string, pos?: number) => {
    const view = viewRef.current;
    if (!view) return;
    const insertPos = Math.min(pos ?? view.state.doc.length, view.state.doc.length);
    isInternalChangeRef.current = true;
    view.dispatch({
      changes: { from: insertPos, insert: text },
      selection: { anchor: insertPos + text.length }
    });
    view.focus();
  }, []);

  const isBlockedUser = imageUserBlocklist?.includes(identity.username);

  // Paste handler (images + Hive URL conversion)
  const handlePaste = useCallback(
    (event: ClipboardEvent, view: EditorView): boolean => {
      if (!event.clipboardData) return false;

      // Check for image paste first
      let hasImage = false;
      for (let i = 0; i < event.clipboardData.items.length; i++) {
        const it = event.clipboardData.items[i];
        if (it.kind === 'file' && it.type.startsWith('image/')) {
          hasImage = true;
          break;
        }
      }
      if (hasImage && !isBlockedUser) {
        event.preventDefault();
        const cursorPos = view.state.selection.main.head;
        onImagePaste(
          // user.username, NOT signer.username: `signer` is null for a keyless
          // lite account, so the old dereference threw before the upload helper
          // (which handles a null signer) could route to the lite path. The
          // file-picker branch below already did this correctly.
          event.clipboardData,
          insertTextAtPosition,
          user.username,
          signer,
          setIsUploading,
          cursorPos,
          processingOptionsRef.current
        );
        return true;
      }

      if (!convertHiveLinksRef.current) return false;

      // Line breaks normalized to "\n": a Windows clipboard carries "\r\n", which
      // CodeMirror stores as ONE character, so the cursor below (from + text
      // length) landed past the end of the doc. The dispatch then threw
      // "Selection points outside of document" after preventDefault, and a
      // multi-line paste with a Hive link inserted nothing.
      const clipboardText = event.clipboardData.getData('text/plain').replace(/\r\n?/g, '\n');
      if (!clipboardText) return false;

      const { from, to } = view.state.selection.main;
      const textBeforeCursor = view.state.sliceDoc(0, from);

      // Detect if pasting inside a markdown link URL position: [text](|cursor)
      const lastLinkOpen = textBeforeCursor.lastIndexOf('](');
      const isInsideMarkdownLinkUrl =
        lastLinkOpen !== -1 && !textBeforeCursor.slice(lastLinkOpen).includes(')');

      let convertedText: string;
      let conversionsCount: number;

      if (isInsideMarkdownLinkUrl) {
        const parsed = parseHiveBlogUrl(clipboardText.trim());
        if (!parsed) return false;
        convertedText = parsed.relativePath;
        conversionsCount = 1;
      } else {
        const result = convertHiveUrlsInText(clipboardText);
        if (!result.hadConversions) return false;
        convertedText = result.convertedText;
        conversionsCount = result.conversionsCount;
      }

      event.preventDefault();

      const currentDoc = view.state.doc.toString();
      const undoValue = currentDoc.slice(0, from) + clipboardText + currentDoc.slice(to);

      isInternalChangeRef.current = true;
      view.dispatch({
        changes: { from, to, insert: convertedText },
        selection: { anchor: from + convertedText.length }
      });

      toast({
        title: t('submit_page.hive_link_converted'),
        description: t('submit_page.hive_link_converted_count', { count: conversionsCount }),
        action: createElement(
          ToastAction,
          {
            altText: t('submit_page.undo'),
            onClick: () => {
              setMarkdownAdapter(undoValue);
            }
          },
          t('submit_page.undo')
        )
      });

      return true;
    },
    [setMarkdownAdapter, signer, user.username, isBlockedUser, t]
  );

  // Stable ref for paste handler so extension doesn't need to be re-created
  const pasteHandlerRef = useRef(handlePaste);
  useEffect(() => {
    pasteHandlerRef.current = handlePaste;
  }, [handlePaste]);

  const { viewRef, editorMountRef } = useCodemirror({
    placeholder,
    ariaLabel,
    windowheight,
    persistedValue,
    onChangeRef,
    pasteHandlerRef,
    isInternalChangeRef,
    lastInputTimeRef
  });

  // Forwards every doc change to the parent AND refreshes undo/redo depth so the
  // toolbar buttons enable/disable in step with the history. The CodeMirror
  // updateListener (use-codemirror.ts) calls this on EVERY docChanged -- typing,
  // paste, image insert, and undo/redo itself -- so the button state stays
  // correct without adding a listener to the editor hook.
  const handleEditorChange = useCallback(
    (value: string) => {
      onChange(value);
      const view = viewRef.current;
      if (view) {
        setCanUndo(undoDepth(view.state) > 0);
        setCanRedo(redoDepth(view.state) > 0);
      }
    },
    [onChange, viewRef]
  );

  useEffect(() => {
    onChangeRef.current = handleEditorChange;
  }, [handleEditorChange]);

  // Undo / redo toolbar actions. Dispatch straight to the view and return focus
  // to the editor (same tabIndex={-1} / focus-back pattern as the formatting
  // buttons); the resulting doc change recomputes the disabled state above.
  const handleUndo = useCallback(() => {
    const view = viewRef.current;
    if (!view) return;
    undo(view);
    view.focus();
  }, [viewRef]);

  const handleRedo = useCallback(() => {
    const view = viewRef.current;
    if (!view) return;
    redo(view);
    view.focus();
  }, [viewRef]);

  // Image upload handler -- supports single and multi-file selection
  const inputImageHandler = useCallback(
    async (event: React.ChangeEvent<HTMLInputElement>) => {
      const fileList = event.target.files;
      if (!fileList || fileList.length === 0) return;
      setInsertImg('');
      const cursorPos = viewRef.current?.state.selection.main.head;

      if (fileList.length === 1) {
        await onImageUpload(
          fileList[0],
          insertTextAtPosition,
          user.username,
          signer,
          setIsUploading,
          cursorPos,
          processingOptions
        );
      } else {
        const files = Array.from(fileList);
        const items: BatchFileItem[] = files.map((f, i) => ({
          id: `${Date.now()}-${i}`,
          originalFile: f,
          status: 'pending' as const,
          error: null,
          resultUrl: null
        }));
        setUploadQueue(items);

        await onBatchImageUpload(
          files,
          insertTextAtPosition,
          user.username,
          signer,
          {
            onFileStart: (i) => {
              setUploadQueue((prev) =>
                prev.map((item, idx) => (idx === i ? { ...item, status: 'processing' } : item))
              );
            },
            onFileProgress: (i, status) => {
              setUploadQueue((prev) => prev.map((item, idx) => (idx === i ? { ...item, status } : item)));
            },
            onFileComplete: (i, url) => {
              setUploadQueue((prev) =>
                prev.map((item, idx) => (idx === i ? { ...item, status: 'done', resultUrl: url } : item))
              );
            },
            onFileError: (i, error) => {
              setUploadQueue((prev) =>
                prev.map((item, idx) => (idx === i ? { ...item, status: 'error', error } : item))
              );
            },
            onAllComplete: () => {
              setTimeout(() => setUploadQueue([]), 3000);
            }
          },
          cursorPos,
          processingOptions
        );
      }
    },
    [insertTextAtPosition, signer, user.username, processingOptions, viewRef]
  );

  // Drag handlers
  const dragHandler = useCallback((event: React.DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.stopPropagation();
    if (event.type === 'dragenter' || event.type === 'dragover') {
      setIsDrag(true);
    } else if (event.type === 'dragleave') {
      setIsDrag(false);
    }
  }, []);

  const dropHandler = useCallback(
    async (event: React.DragEvent<HTMLDivElement>) => {
      event.preventDefault();
      event.stopPropagation();
      setIsDrag(false);
      const cursorPos = viewRef.current?.state.selection.main.head;
      await onImageDrop(
        // Same null-signer dereference as the paste handler above.
        event.dataTransfer,
        insertTextAtPosition,
        user.username,
        signer,
        setIsUploading,
        cursorPos,
        processingOptions
      );
    },
    [insertTextAtPosition, signer, user.username, processingOptions, viewRef]
  );

  // Toolbar buttons
  const toolbarButtons = useMemo(() => getToolbarButtons(t), [t]);

  const handleToolbarClick = useCallback(
    (action: (view: EditorView) => void) => {
      const view = viewRef.current;
      if (!view) return;
      action(view);
    },
    [viewRef]
  );

  // Spoiler button handler
  const handleSpoiler = useCallback(() => {
    const view = viewRef.current;
    if (!view) return;
    const spoilerTemplate = '>! [Click to reveal] Your spoiler content';
    const pos = view.state.selection.main.head;
    view.dispatch({
      changes: { from: pos, insert: spoilerTemplate },
      selection: {
        anchor: pos + spoilerTemplate.indexOf('Your spoiler content'),
        head: pos + spoilerTemplate.length
      }
    });
    view.focus();
  }, [viewRef]);

  // Focus editor on container click
  const focusEditor = useCallback(() => {
    viewRef.current?.focus();
  }, [viewRef]);

  const editorBody = (
    // ★ The editor is now the TOP of a three-part stack: editor, then the
    //   persistent-settings strip (EditorOptionsBar), then the caller's
    //   "insert images by dragging" hint, which already carries `rounded-b-md
    //   border-x border-b`. So this piece drops its own bottom border and
    //   bottom radius; the strip's top border becomes the divider between them.
    <div
      className={cn('relative cursor-text overflow-hidden rounded-t-md border-x border-t border-border', {
        '!bg-red-400/20': isDrag
      })}
      onClick={focusEditor}
      onDragEnter={isBlockedUser ? undefined : dragHandler}
      onDragOver={isBlockedUser ? undefined : dragHandler}
      onDragLeave={isBlockedUser ? undefined : dragHandler}
      onDrop={isBlockedUser ? undefined : dropHandler}
    >
      <EditorToolbar
        toolbarButtons={toolbarButtons}
        isBlockedUser={isBlockedUser}
        onToolbarClick={handleToolbarClick}
        onSpoilerClick={handleSpoiler}
        onUndo={handleUndo}
        onRedo={handleRedo}
        canUndo={canUndo}
        canRedo={canRedo}
        inputRef={inputRef}
        t={t}
      />
      <div ref={editorMountRef} />
      {isUploading && uploadQueue.length === 0 && (
        <div className="absolute inset-0 z-10 flex items-center justify-center bg-background/50">
          <div className="flex items-center gap-2 rounded-md bg-background px-4 py-2 shadow-md">
            <CircleSpinner loading size={18} color="#dc2626" />
            <span className="text-sm font-medium">{t('submit_page.uploading_image')}</span>
          </div>
        </div>
      )}
      {uploadQueue.length > 0 && (
        <div className="absolute inset-0 z-10 flex items-center justify-center bg-background/50">
          <div className="max-h-60 w-80 overflow-y-auto rounded-md bg-background p-4 shadow-md">
            <p className="mb-2 text-sm font-medium">
              {t('submit_page.uploading_images', { count: uploadQueue.length })}
            </p>
            {uploadQueue.map((item) => (
              <div key={item.id} className="mb-1.5 flex items-center gap-2 text-caption">
                {item.status === 'done' && <Icons.check className="h-3 w-3 shrink-0 text-green-600" />}
                {item.status === 'error' && <Icons.close className="h-3 w-3 shrink-0 text-destructive" />}
                {(item.status === 'pending' ||
                  item.status === 'processing' ||
                  item.status === 'uploading') && <CircleSpinner loading size={12} color="#dc2626" />}
                <span className="flex-1 truncate">{item.originalFile.name}</span>
                {item.status === 'error' && (
                  <span className="shrink-0 text-destructive" title={item.error ?? undefined}>
                    {t('submit_page.image_processing_failed')}
                  </span>
                )}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );

  return (
    <div ref={containerRef}>
      {!isBlockedUser && (
        <input
          ref={inputRef}
          className="hidden"
          type="file"
          accept=".jpg,.png,.jpeg,.jfif,.gif,.webp,.heic,.heif"
          multiple
          name="images"
          value={insertImg}
          onChange={inputImageHandler}
        />
      )}
      {editorBody}
      {/*
       * ★ THE OPTIONS STRIP IS GONE, THE BEHAVIOUR IS NOT (2026-08-16, owner).
       *
       * "Convert Hive links" and "Optimize images" were two persistent
       * preferences shown under every editor, including a one-line reply box.
       * Both already defaulted to TRUE and both stay TRUE: the state above is
       * untouched, so pasting a peakd/ecency/hive.blog URL still rewrites to a
       * frontend-agnostic `/@user/permlink`, and uploads still get compressed.
       * Hiding the controls changes nothing a reader can observe except the
       * clutter.
       *
       * Kept as state rather than hardcoded `true` so restoring the strip is
       * one JSX block, and so `image-processing.ts` keeps its existing
       * `optimize` parameter contract. Note that with `optimize` off images are
       * still converted (HEIC) and still resized when oversized, so this is not
       * a load-bearing safety switch either way.
       *
       * `EditorOptionsBar.tsx` is intentionally left on disk, unimported.
       */}
    </div>
  );
};

export default MdEditor;
