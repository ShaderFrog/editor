import MonacoEditor, {
  BeforeMount,
  Monaco,
  OnMount,
} from '@monaco-editor/react';
// import * as monaco from 'monaco-editor/esm/vs/editor/editor.api';
import { languages, editor } from 'monaco-editor';
import { monacoGlsl } from '../monaco-glsl';

// Each editor with an identity (a node id) gets its own Monaco model, at this
// path. Passing `path` makes @monaco-editor/react reuse the model when you
// switch nodes, and `keepCurrentModel` stops it from disposing the model on
// unmount. That keeps each node's undo history, cursor and scroll position.
const modelPath = (identity: string) => `shaderfrog-node-${identity}.glsl`;

// Error decorations, per model, so switching models clears the right ones
const decorationIds = new WeakMap<editor.ITextModel, string[]>();

import { Engine, NodeErrors } from '@core';
import { usePrevious } from '../hooks/usePrevious';
import { useCallback, useEffect, useRef, useState } from 'react';
import { GlslSyntaxError } from '@shaderfrog/glsl-parser';
import { AnyFn } from '@editor/util/types';

import styles from '../styles/editor.module.css';
import { SMALL_SCREEN_WIDTH, useWindowSize } from '../hooks/useWindowSize';

const consoleError = console.error;
let callback: Function;
console.error = (...args: any[]) => {
  if (callback) {
    callback(...args);
  }
  return consoleError.apply(console, args);
};

type CodeEditorProps = {
  engine: Engine;
  identity?: string;
  defaultValue?: string;
  errors?: NodeErrors;
  value?: string;
  readOnly?: boolean;
  onChange?: AnyFn;
  onSave?: AnyFn;
  onCompile?: AnyFn;
};
const CodeEditor = ({
  engine,
  identity,
  errors,
  value,
  defaultValue,
  readOnly,
  onChange,
  onSave,
  onCompile,
}: CodeEditorProps) => {
  const lastErrors = usePrevious(errors);
  const lastIdentity = usePrevious(identity);
  const [errored, setErrored] = useState(false);

  useEffect(() => {
    callback = (...args: any[]) => {
      const arg = args?.[0];
      if (
        typeof arg === 'string' &&
        arg.startsWith('Monaco initialization: error')
      ) {
        setErrored(true);
      }
    };
  }, []);

  const beforeMount: BeforeMount = (monaco) => {
    monacoGlsl(monaco);

    monaco.editor.defineTheme('frogTheme', {
      base: 'vs-dark', // can also be vs-dark or hc-black
      inherit: true, // can also be false to completely replace the builtin rules
      rules: [
        {
          token: 'comment',
          foreground: 'ffa500',
          fontStyle: 'italic underline',
        },
        { token: 'comment.js', foreground: '008800', fontStyle: 'bold' },
        { token: 'comment.css', foreground: '0000ff' }, // will inherit fontStyle from `comment` above
      ],
      colors: {
        'editor.background': '#000000',
      },
    });

    monaco.languages.registerCompletionItemProvider('glsl', {
      provideCompletionItems: (model, position) => {
        const word = model.getWordUntilPosition(position);
        const range = {
          startLineNumber: position.lineNumber,
          endLineNumber: position.lineNumber,
          startColumn: word.startColumn,
          endColumn: word.endColumn,
        };
        const suggestions = [
          ...engine.preserve.values(),
        ].map<languages.CompletionItem>((keyword) => ({
          label: keyword,
          kind: monaco.languages.CompletionItemKind.Text,
          insertText: keyword,
          range,
        }));
        return {
          suggestions,
        };
      },
    });
  };

  const editorRef = useRef<editor.IStandaloneCodeEditor>();
  const monacoRef = useRef<Monaco>();

  // Set while replacing a kept model's text, so that doesn't count as an edit
  const syncing = useRef(false);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const handleChange = useCallback((value: string | undefined) => {
    if (!syncing.current) {
      onChangeRef.current?.(value);
    }
  }, []);

  // A kept model can be out of date if the node's source changed outside the
  // code editor, or if another shader with the same node ids was loaded. Reset
  // it to the current source. This clears that model's undo history, which is
  // right for a different shader.
  const syncModel = useCallback(() => {
    const model = editorRef.current?.getModel();
    if (!model || defaultValue === undefined) {
      return;
    }
    if (model.getValue() !== defaultValue) {
      syncing.current = true;
      model.setValue(defaultValue);
      syncing.current = false;
    }
  }, [defaultValue]);

  const onMount: OnMount = (editor, monaco) => {
    editorRef.current = editor;
    monacoRef.current = monaco;
    if (identity) {
      syncModel();
    }
    checkErrors();

    if (onSave) {
      editor.addAction({
        id: 'save',
        label: 'Save',
        keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS],
        run: () => {
          onSave?.();
        },
      });
      editor.addAction({
        id: 'compile',
        label: 'Compile',
        keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyCode.Quote],
        run: () => {
          onCompile?.();
        },
      });
    }
  };

  const checkErrors = useCallback(() => {
    if (!editorRef.current || !monacoRef.current) {
      return;
    }

    // Highlight error lines
    const nodeErrors = errors?.errors || [];
    const model = editorRef.current.getModel()!;

    // Show the first error on each line inline after the code, like VSCode's
    // Error Lens. Hovering the line still shows every full message.
    const messagesByLine = nodeErrors.reduce<Record<number, string[]>>(
      (acc, error) => {
        const line = Math.min(
          typeof error === 'string' ? 1 : error?.location?.start?.line || 1,
          model.getLineCount()
        );
        const message = (typeof error === 'string' ? error : error.message)
          .split('\n')[0]
          .trim();
        acc[line] = [...(acc[line] || []), message];
        return acc;
      },
      {}
    );
    const inlineMessages = Object.entries(messagesByLine).map(
      ([lineStr, messages]) => {
        const line = parseInt(lineStr, 10);
        const first =
          messages[0].length > 150
            ? `${messages[0].substring(0, 150)}…`
            : messages[0];
        const more =
          messages.length > 1 ? ` (+${messages.length - 1} more)` : '';
        return {
          // Cover the whole line, and grow when typing at the end, so the
          // message stays after the code while editing
          range: {
            startLineNumber: line,
            startColumn: 1,
            endLineNumber: line,
            endColumn: model.getLineMaxColumn(line),
          },
          options: {
            stickiness:
              monacoRef.current!.editor.TrackedRangeStickiness
                .GrowsOnlyWhenTypingAfter,
            after: {
              content: `${first}${more}`,
              inlineClassName: 'lineErrorMessage',
              cursorStops:
                monacoRef.current!.editor.InjectedTextCursorStops.None,
            },
          },
        };
      }
    );

    // Highlight the gutter and the code background. deltaDecorations clears
    // the previous decorations apparently. it's deprecated but there's no
    // clear replacement method, since createDecorationsCollection doesn't
    // have a way to clear
    decorationIds.set(
      model,
      model.deltaDecorations(decorationIds.get(model) || [], [
        ...(
          nodeErrors.filter(
            (error) => typeof error !== 'string'
          ) as GlslSyntaxError[]
        ).map((error) => ({
          range: {
            startLineNumber: error?.location?.start?.line || 0,
            startColumn: 1,
            endLineNumber: error?.location?.end?.line || 0,
            endColumn: 1000,
          },
          options: {
            isWholeLine: true,
            inlineClassName: 'lineError',
            linesDecorationsClassName: 'lineError',
          },
        })),
        ...inlineMessages,
      ])
    );

    monacoRef.current.editor.setModelMarkers(
      model,
      'owner',
      nodeErrors.map((error) =>
        typeof error === 'string'
          ? {
              startLineNumber: 1,
              startColumn: 1,
              endLineNumber: 1,
              endColumn: 1,
              message: error,
              severity: monacoRef.current!.MarkerSeverity.Error,
            }
          : {
              startLineNumber: error?.location?.start?.line,
              startColumn: 1, // error?.location?.start?.column,
              endLineNumber: error?.location?.end?.line,
              endColumn: 1000, // error?.location?.end?.column,
              message: error.message,
              severity: monacoRef.current!.MarkerSeverity.Error,
            }
      )
    );
  }, [errors]);

  useEffect(() => {
    if (!editorRef.current) {
      return;
    }
    // MonacoEditor's own effect has already swapped to this identity's model
    // (child effects run first), so only its text might need updating
    if (identity !== lastIdentity) {
      syncModel();
    }
    checkErrors();
  }, [identity, lastIdentity, syncModel, checkErrors]);

  const windowSize = useWindowSize();
  const isSmallScreen = windowSize.width < SMALL_SCREEN_WIDTH;

  // Monaco is not supported on mobile
  return errored || isSmallScreen ? (
    <textarea
      spellCheck={false}
      className={styles.fallbackEditor}
      {...(value !== undefined ? { value } : {})}
      defaultValue={defaultValue}
      onChange={(e) => {
        onChange?.(e.target.value);
      }}
      style={{ width: '100%', height: '100%' }}
    ></textarea>
  ) : (
    <MonacoEditor
      height="100%"
      language="glsl"
      theme="frogTheme"
      {...(value !== undefined ? { value } : {})}
      {...(identity ? { path: modelPath(identity), keepCurrentModel: true } : {})}
      defaultValue={defaultValue}
      onChange={handleChange}
      options={{
        readOnly,
        minimap: { enabled: false },
      }}
      onMount={onMount}
      beforeMount={beforeMount}
    />
  );
};

export default CodeEditor;
