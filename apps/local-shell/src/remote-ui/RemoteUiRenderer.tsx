/**
 * Trusted host renderer: validated protocol trees → Astryx components.
 * Unknown types/props render a safe error placeholder; never raw HTML/CSS/scripts.
 */

import { Fragment, type ReactNode, useMemo, useRef } from 'react';
import { Badge } from '@astryxdesign/core/Badge';
import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { Card } from '@astryxdesign/core/Card';
import { CheckboxInput } from '@astryxdesign/core/CheckboxInput';
import { Code } from '@astryxdesign/core/Code';
import { DateInput } from '@astryxdesign/core/DateInput';
import { Divider } from '@astryxdesign/core/Divider';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { Field } from '@astryxdesign/core/Field';
import { Grid } from '@astryxdesign/core/Grid';
import { Heading } from '@astryxdesign/core/Heading';
import { HStack } from '@astryxdesign/core/HStack';
import { Link } from '@astryxdesign/core/Link';
import { NumberInput } from '@astryxdesign/core/NumberInput';
import { Selector } from '@astryxdesign/core/Selector';
import { Spinner } from '@astryxdesign/core/Spinner';
import { Switch } from '@astryxdesign/core/Switch';
import { Table } from '@astryxdesign/core/Table';
import { Tab, TabList } from '@astryxdesign/core/TabList';
import { Text } from '@astryxdesign/core/Text';
import { TextArea } from '@astryxdesign/core/TextArea';
import { TextInput } from '@astryxdesign/core/TextInput';
import { VStack } from '@astryxdesign/core/VStack';
import {
  isInternalRoute,
  MAX_NODE_COUNT,
  MAX_TREE_DEPTH,
  measureTree,
  resolveTableRowKey,
  sanitizeText,
  validateUiTree,
  type ActionRef,
  type ComponentType,
  type GridColumns,
  type SemanticRole,
  type UiNode,
} from '@meitheal/ui-protocol';
import { DialogHost } from './DialogHost';
import { resolveImageSource } from './images';
import { filterNodeProps } from './props';
import { SafeErrorPlaceholder } from './SafeErrorPlaceholder';
import {
  gridColumnClass,
  mapAlign,
  mapBadgeVariant,
  mapButtonVariant,
  mapCardTone,
  mapDividerTone,
  mapGap,
  mapGapRequired,
  mapImageSizePx,
  mapJustify,
  mapMaxWidthClass,
  mapSize,
  mapTextVariant,
  mapToneToBannerStatus,
  mapToneToTextColor,
} from './tokens';
import type { RemoteUiHostHandlers, RemoteUiRenderReport } from './types';

export interface RemoteUiRendererProps {
  readonly tree: UiNode;
  readonly handlers: RemoteUiHostHandlers;
  /** Skip re-validation when the session client already validated. */
  readonly skipValidate?: boolean;
  readonly onReport?: (report: RemoteUiRenderReport) => void;
}

type RenderCtx = {
  handlers: RemoteUiHostHandlers;
  path: string;
  errors: { path: string; message: string }[];
  depth: number;
  nodeCount: number;
};

function report(ctx: RenderCtx, message: string): ReactNode {
  ctx.errors.push({ path: ctx.path, message });
  ctx.handlers.onRenderError?.(message, ctx.path);
  return <SafeErrorPlaceholder message={message} />;
}

function textOf(value: unknown): string {
  return sanitizeText(typeof value === 'string' ? value : '');
}

function asActionRef(value: unknown): ActionRef | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const action = (value as { action?: unknown }).action;
  if (typeof action !== 'string' || action.length === 0) return undefined;
  const args = (value as { args?: unknown }).args;
  if (args === undefined) return { action };
  return { action, args: args as ActionRef['args'] };
}

function withMaxWidth(props: Record<string, unknown>, child: ReactNode): ReactNode {
  const cls = mapMaxWidthClass(props['maxWidth'] as never);
  if (cls === undefined) return child;
  return <div className={`rui-max ${cls}`}>{child}</div>;
}

function layoutA11y(props: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  if (typeof props['role'] === 'string') out['role'] = props['role'];
  if (typeof props['ariaLabel'] === 'string') out['aria-label'] = textOf(props['ariaLabel']);
  if (typeof props['ariaDescribedBy'] === 'string') {
    out['aria-describedby'] = `rui-node-${props['ariaDescribedBy']}`;
  }
  return out;
}

function nodeDomId(node: UiNode): string | undefined {
  return node.id !== undefined ? `rui-node-${node.id}` : undefined;
}

function withId(node: UiNode): { id: string } | Record<string, never> {
  const id = nodeDomId(node);
  return id !== undefined ? { id } : {};
}

function renderChildren(ctx: RenderCtx, children: readonly UiNode[] | undefined): ReactNode[] {
  if (children === undefined) return [];
  return children.map((child, index) =>
    renderNode(
      {
        ...ctx,
        path: `${ctx.path}/children/${index}`,
        depth: ctx.depth + 1,
      },
      child,
      index,
    ),
  );
}

function fieldValue(handlers: RemoteUiHostHandlers, name: string, wired: unknown): unknown {
  if (Object.prototype.hasOwnProperty.call(handlers.formValues, name)) {
    return handlers.formValues[name];
  }
  return wired;
}

type Renderer = (ctx: RenderCtx, node: UiNode, props: Record<string, unknown>) => ReactNode;

const RENDERERS: Record<ComponentType, Renderer> = {
  Box: (ctx, node, props) => {
    const gap = mapGap(props['gap'] as never);
    const padding = mapGap(props['padding'] as never);
    return withMaxWidth(
      props,
      <VStack
        {...withId(node)}
        {...(gap !== undefined ? { gap } : {})}
        {...(padding !== undefined ? { padding } : {})}
        {...layoutA11y(props)}
      >
        {renderChildren(ctx, node.children)}
      </VStack>,
    );
  },
  Stack: (ctx, node, props) => {
    const gap = mapGapRequired(props['gap'] as never, 3);
    const align = mapAlign(props['align'] as never);
    const justify = mapJustify(props['justify'] as never);
    return withMaxWidth(
      props,
      <VStack
        {...withId(node)}
        gap={gap}
        {...(align !== undefined ? { align } : {})}
        {...(justify !== undefined ? { justify } : {})}
        {...layoutA11y(props)}
      >
        {renderChildren(ctx, node.children)}
      </VStack>,
    );
  },
  HStack: (ctx, node, props) => {
    const gap = mapGapRequired(props['gap'] as never, 3);
    const align = mapAlign(props['align'] as never);
    const justify = mapJustify(props['justify'] as never);
    return withMaxWidth(
      props,
      <HStack
        {...withId(node)}
        gap={gap}
        {...(align !== undefined ? { align } : {})}
        {...(justify !== undefined ? { justify } : {})}
        {...layoutA11y(props)}
      >
        {renderChildren(ctx, node.children)}
      </HStack>,
    );
  },
  VStack: (ctx, node, props) => {
    const gap = mapGapRequired(props['gap'] as never, 3);
    const align = mapAlign(props['align'] as never);
    const justify = mapJustify(props['justify'] as never);
    return withMaxWidth(
      props,
      <VStack
        {...withId(node)}
        gap={gap}
        {...(align !== undefined ? { align } : {})}
        {...(justify !== undefined ? { justify } : {})}
        {...layoutA11y(props)}
      >
        {renderChildren(ctx, node.children)}
      </VStack>,
    );
  },
  Grid: (ctx, node, props) => {
    const columns = props['columns'] as GridColumns;
    const gap = mapGap(props['gap'] as never);
    const a11y = layoutA11y(props);
    if (typeof columns === 'number') {
      return withMaxWidth(
        props,
        <Grid {...withId(node)} columns={columns} {...(gap !== undefined ? { gap } : {})} {...a11y}>
          {renderChildren(ctx, node.children)}
        </Grid>,
      );
    }
    const max = columns.lg ?? columns.md ?? columns.sm ?? columns.base ?? 1;
    const base = columns.base ?? columns.sm ?? 1;
    return withMaxWidth(
      props,
      <div
        {...withId(node)}
        className={`rui-grid ${gridColumnClass(base)}`}
        data-rui-grid-max={max}
        {...a11y}
      >
        <Grid columns={{ minWidth: 160, max }} {...(gap !== undefined ? { gap } : {})}>
          {renderChildren(ctx, node.children)}
        </Grid>
      </div>,
    );
  },
  Divider: (_ctx, node, props) => (
    <Divider {...withId(node)} variant={mapDividerTone(props['tone'] as never)} />
  ),
  Card: (ctx, node, props) => {
    const padding = mapGap(props['padding'] as never);
    return withMaxWidth(
      props,
      <Card
        {...withId(node)}
        padding={padding ?? 4}
        variant={mapCardTone(props['tone'] as never)}
        {...layoutA11y(props)}
      >
        <VStack gap={2}>{renderChildren(ctx, node.children)}</VStack>
      </Card>,
    );
  },
  Text: (_ctx, node, props) => {
    const mapped = mapTextVariant(props['variant'] as never);
    const toneColor = mapToneToTextColor(props['tone'] as never);
    const color = toneColor ?? mapped.color;
    return (
      <Text {...withId(node)} type={mapped.type} {...(color !== undefined ? { color } : {})}>
        {textOf(props['content'])}
      </Text>
    );
  },
  Heading: (_ctx, node, props) => {
    const levelRaw = props['level'];
    const level =
      typeof levelRaw === 'number' && levelRaw >= 1 && levelRaw <= 6
        ? (levelRaw as 1 | 2 | 3 | 4 | 5 | 6)
        : 2;
    return (
      <Heading {...withId(node)} level={level}>
        {textOf(props['content'])}
      </Heading>
    );
  },
  Code: (_ctx, node, props) => <Code {...withId(node)}>{textOf(props['content'])}</Code>,
  Label: (_ctx, node, props) => {
    const color = mapToneToTextColor(props['tone'] as never);
    return (
      <Text {...withId(node)} type="label" {...(color !== undefined ? { color } : {})}>
        {textOf(props['content'])}
      </Text>
    );
  },
  Field: (ctx, node, props) => {
    const child = node.children?.[0];
    const inputId =
      child?.id !== undefined
        ? `rui-node-${child.id}`
        : `rui-field-${ctx.path.replace(/\W+/g, '-')}`;
    const error = typeof props['error'] === 'string' ? textOf(props['error']) : undefined;
    return (
      <Field
        {...withId(node)}
        label={textOf(props['label'])}
        inputID={inputId}
        {...(typeof props['description'] === 'string'
          ? { description: textOf(props['description']) }
          : {})}
        {...(error !== undefined && error.length > 0
          ? { status: { type: 'error' as const, message: error } }
          : {})}
      >
        {renderChildren(ctx, node.children)}
      </Field>
    );
  },
  TextInput: (ctx, node, props) => {
    const name = String(props['name'] ?? '');
    const value = fieldValue(ctx.handlers, name, props['value']);
    return (
      <TextInput
        {...withId(node)}
        label={textOf(props['label'])}
        htmlName={name}
        value={typeof value === 'string' ? value : ''}
        isDisabled={props['disabled'] === true}
        isRequired={props['required'] === true}
        {...(typeof props['description'] === 'string'
          ? { description: textOf(props['description']) }
          : {})}
        {...(typeof props['placeholder'] === 'string'
          ? { placeholder: textOf(props['placeholder']) }
          : {})}
        onChange={(next) => {
          if (node.id !== undefined) ctx.handlers.onInputChange(node.id, name, next);
        }}
      />
    );
  },
  NumberInput: (ctx, node, props) => {
    const name = String(props['name'] ?? '');
    const value = fieldValue(ctx.handlers, name, props['value']);
    return (
      <NumberInput
        {...withId(node)}
        label={textOf(props['label'])}
        htmlName={name}
        value={typeof value === 'number' ? value : undefined}
        isDisabled={props['disabled'] === true}
        isRequired={props['required'] === true}
        {...(typeof props['min'] === 'number' ? { min: props['min'] } : {})}
        {...(typeof props['max'] === 'number' ? { max: props['max'] } : {})}
        {...(typeof props['step'] === 'number' ? { step: props['step'] } : {})}
        {...(typeof props['description'] === 'string'
          ? { description: textOf(props['description']) }
          : {})}
        onChange={(next) => {
          if (node.id !== undefined) ctx.handlers.onInputChange(node.id, name, next);
        }}
      />
    );
  },
  TextArea: (ctx, node, props) => {
    const name = String(props['name'] ?? '');
    const value = fieldValue(ctx.handlers, name, props['value']);
    return (
      <TextArea
        {...withId(node)}
        label={textOf(props['label'])}
        htmlName={name}
        value={typeof value === 'string' ? value : ''}
        isDisabled={props['disabled'] === true}
        isRequired={props['required'] === true}
        {...(typeof props['rows'] === 'number' ? { rows: props['rows'] } : {})}
        {...(typeof props['description'] === 'string'
          ? { description: textOf(props['description']) }
          : {})}
        {...(typeof props['placeholder'] === 'string'
          ? { placeholder: textOf(props['placeholder']) }
          : {})}
        onChange={(next) => {
          if (node.id !== undefined) ctx.handlers.onInputChange(node.id, name, next);
        }}
      />
    );
  },
  Select: (ctx, node, props) => {
    const name = String(props['name'] ?? '');
    const value = fieldValue(ctx.handlers, name, props['value']);
    const optionsRaw = Array.isArray(props['options']) ? props['options'] : [];
    const options = optionsRaw
      .filter((o): o is { value: string; label: string } => {
        if (o === null || typeof o !== 'object') return false;
        const rec = o as Record<string, unknown>;
        return typeof rec['value'] === 'string' && typeof rec['label'] === 'string';
      })
      .map((o) => ({ value: o.value, label: textOf(o.label) }));
    return (
      <Selector
        {...withId(node)}
        label={textOf(props['label'])}
        htmlName={name}
        options={options}
        value={typeof value === 'string' ? value : ''}
        isDisabled={props['disabled'] === true}
        isRequired={props['required'] === true}
        {...(typeof props['description'] === 'string'
          ? { description: textOf(props['description']) }
          : {})}
        onChange={(next) => {
          if (node.id !== undefined) ctx.handlers.onInputChange(node.id, name, next);
        }}
      />
    );
  },
  Checkbox: (ctx, node, props) => {
    const name = String(props['name'] ?? '');
    const value = fieldValue(ctx.handlers, name, props['checked']);
    return (
      <CheckboxInput
        {...withId(node)}
        label={textOf(props['label'])}
        htmlName={name}
        value={value === true}
        isDisabled={props['disabled'] === true}
        {...(typeof props['description'] === 'string'
          ? { description: textOf(props['description']) }
          : {})}
        onChange={(next) => {
          if (node.id !== undefined) ctx.handlers.onInputChange(node.id, name, next);
        }}
      />
    );
  },
  Switch: (ctx, node, props) => {
    const name = String(props['name'] ?? '');
    const value = fieldValue(ctx.handlers, name, props['checked']);
    return (
      <Switch
        {...withId(node)}
        label={textOf(props['label'])}
        htmlName={name}
        value={value === true}
        isDisabled={props['disabled'] === true}
        {...(typeof props['description'] === 'string'
          ? { description: textOf(props['description']) }
          : {})}
        onChange={(next) => {
          if (node.id !== undefined) ctx.handlers.onInputChange(node.id, name, next);
        }}
      />
    );
  },
  DateInput: (ctx, node, props) => {
    const name = String(props['name'] ?? '');
    const value = fieldValue(ctx.handlers, name, props['value']);
    return (
      <DateInput
        {...withId(node)}
        label={textOf(props['label'])}
        {...(typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)
          ? {
              value:
                value as `${number}${number}${number}${number}-${number}${number}-${number}${number}`,
            }
          : {})}
        isDisabled={props['disabled'] === true}
        isRequired={props['required'] === true}
        {...(typeof props['description'] === 'string'
          ? { description: textOf(props['description']) }
          : {})}
        onChange={(next) => {
          if (node.id !== undefined) ctx.handlers.onInputChange(node.id, name, next ?? '');
        }}
      />
    );
  },
  Button: (ctx, node, props) => {
    const ref = asActionRef(props['onClick']);
    return (
      <Button
        {...withId(node)}
        label={textOf(props['label'])}
        variant={mapButtonVariant(props['variant'] as never)}
        size={mapSize(props['size'] as never)}
        isDisabled={props['disabled'] === true}
        onClick={() => {
          if (ref !== undefined) ctx.handlers.onAction(ref, { ...ctx.handlers.formValues });
        }}
      />
    );
  },
  Form: (ctx, node, props) => {
    const submit = asActionRef(props['onSubmit']);
    return (
      <form
        {...withId(node)}
        className="rui-form"
        onSubmit={(e) => {
          e.preventDefault();
          if (submit !== undefined) {
            ctx.handlers.onFormSubmit(submit, { ...ctx.handlers.formValues });
          }
        }}
      >
        <VStack gap={3}>{renderChildren(ctx, node.children)}</VStack>
      </form>
    );
  },
  Table: (ctx, node, props) => {
    const caption = textOf(props['caption']);
    const columnsRaw = Array.isArray(props['columns']) ? props['columns'] : [];
    const rowsRaw = Array.isArray(props['rows']) ? props['rows'] : [];
    const rowKeyCol = typeof props['rowKey'] === 'string' ? props['rowKey'] : undefined;
    const density = props['density'] === 'normal' ? 'balanced' : 'compact';
    const columns = columnsRaw
      .filter((c): c is { key: string; header: string } => {
        if (c === null || typeof c !== 'object') return false;
        const rec = c as Record<string, unknown>;
        return typeof rec['key'] === 'string' && typeof rec['header'] === 'string';
      })
      .map((c) => ({
        key: c.key,
        header: textOf(c.header),
        renderCell: (row: Record<string, unknown>) => {
          const v = row[c.key];
          if (v === null || v === undefined) return <Text color="secondary">—</Text>;
          if (typeof v === 'object' && !Array.isArray(v) && v !== null) {
            const cell = v as Record<string, unknown>;
            if (cell['kind'] === 'badge') {
              return (
                <Badge
                  label={textOf(String(cell['label'] ?? ''))}
                  variant={mapBadgeVariant(cell['variant'] as never)}
                />
              );
            }
            if (cell['kind'] === 'link') {
              const href = typeof cell['href'] === 'string' ? cell['href'] : '';
              const label = textOf(String(cell['label'] ?? ''));
              if (isInternalRoute(href)) {
                return (
                  <Link label={label} onClick={() => ctx.handlers.onNavigate(href)}>
                    {label}
                  </Link>
                );
              }
              return <Text color="secondary">{label}</Text>;
            }
            if (cell['kind'] === 'text') {
              return <Text>{textOf(String(cell['value'] ?? ''))}</Text>;
            }
          }
          return <Text>{textOf(String(v))}</Text>;
        },
      }));
    const data = rowsRaw
      .filter(
        (r): r is Record<string, unknown> =>
          r !== null && typeof r === 'object' && !Array.isArray(r),
      )
      .map((row, index) => {
        const key = resolveTableRowKey(row, rowKeyCol) ?? `row-${index}`;
        return { ...row, __ruiKey: key };
      });
    return (
      <div className="data-table-wrap rui-table" {...withId(node)}>
        <Table
          data={data}
          idKey="__ruiKey"
          density={density}
          dividers="rows"
          columns={columns}
          aria-label={caption}
        />
        {data.length > 0 ? <span className="rui-table-caption">{caption}</span> : null}
      </div>
    );
  },
  List: (ctx, node, props) => {
    const gap = mapGapRequired(props['gap'] as never, 2);
    return (
      <VStack
        {...withId(node)}
        gap={gap}
        role={typeof props['role'] === 'string' ? (props['role'] as SemanticRole) : 'list'}
        {...layoutA11y(props)}
      >
        {renderChildren(ctx, node.children)}
      </VStack>
    );
  },
  Badge: (_ctx, node, props) => (
    <Badge
      {...withId(node)}
      label={textOf(props['label'])}
      variant={mapBadgeVariant(props['variant'] as never)}
    />
  ),
  Banner: (_ctx, node, props) => (
    <Banner
      {...withId(node)}
      status={mapToneToBannerStatus(props['tone'] as never)}
      title={textOf(props['title'])}
      {...(typeof props['description'] === 'string'
        ? { description: textOf(props['description']) }
        : {})}
    />
  ),
  Alert: (_ctx, node, props) => (
    <Banner
      {...withId(node)}
      status={mapToneToBannerStatus(props['tone'] as never)}
      title={textOf(props['title'])}
      role="alert"
      {...(typeof props['description'] === 'string'
        ? { description: textOf(props['description']) }
        : {})}
    />
  ),
  EmptyState: (ctx, node, props) => {
    const actionsRaw = Array.isArray(props['actions']) ? props['actions'] : [];
    const actions =
      actionsRaw.length === 0
        ? undefined
        : actionsRaw.map((raw, i) => {
            if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
            const rec = raw as Record<string, unknown>;
            const ref = asActionRef(rec['onClick']);
            if (ref === undefined) return null;
            return (
              <Button
                key={`empty-action-${i}`}
                label={textOf(String(rec['label'] ?? 'Action'))}
                variant={mapButtonVariant(rec['variant'] as never)}
                onClick={() => ctx.handlers.onAction(ref)}
              />
            );
          });
    const actionNodes = actions?.filter(Boolean);
    return (
      <EmptyState
        {...withId(node)}
        title={textOf(props['title'])}
        {...(typeof props['description'] === 'string'
          ? { description: textOf(props['description']) }
          : {})}
        {...(actionNodes !== undefined && actionNodes.length > 0
          ? { actions: <>{actionNodes}</> }
          : {})}
      />
    );
  },
  Spinner: (_ctx, node, props) => (
    <Spinner
      {...withId(node)}
      label={textOf(props['label'])}
      size={mapSize(props['size'] as never)}
    />
  ),
  Tabs: (ctx, node, props) => {
    const itemsRaw = Array.isArray(props['items']) ? props['items'] : [];
    const items = itemsRaw.filter(
      (i): i is { id: string; label: string } =>
        i !== null &&
        typeof i === 'object' &&
        typeof (i as { id?: unknown }).id === 'string' &&
        typeof (i as { label?: unknown }).label === 'string',
    );
    const activeId =
      typeof props['activeId'] === 'string' && props['activeId'].length > 0
        ? props['activeId']
        : (items[0]?.id ?? '');
    const onChange = asActionRef(props['onChange']);
    const panels = node.children ?? [];
    return (
      <VStack {...withId(node)} gap={3}>
        <TabList
          value={activeId}
          role="tablist"
          onChange={(value) => {
            if (onChange !== undefined) {
              const base =
                typeof onChange.args === 'object' &&
                onChange.args !== null &&
                !Array.isArray(onChange.args)
                  ? (onChange.args as Record<string, unknown>)
                  : {};
              ctx.handlers.onAction({
                action: onChange.action,
                args: { ...base, tabId: value },
              });
            }
          }}
        >
          {items.map((item) => (
            <Tab key={item.id} value={item.id} label={textOf(item.label)} />
          ))}
        </TabList>
        {panels.map((panel, index) => {
          const item = items[index];
          const hidden = item !== undefined && item.id !== activeId;
          return (
            <div
              key={panel.id ?? `panel-${index}`}
              role="tabpanel"
              hidden={hidden}
              id={panel.id !== undefined ? `rui-node-${panel.id}` : undefined}
            >
              {!hidden
                ? renderNode(
                    { ...ctx, path: `${ctx.path}/children/${index}`, depth: ctx.depth + 1 },
                    panel,
                    index,
                  )
                : null}
            </div>
          );
        })}
      </VStack>
    );
  },
  Dialog: (ctx, node, props) => {
    const onClose = asActionRef(props['onClose']);
    return (
      <DialogHost
        title={textOf(props['title'])}
        open={props['open'] === true}
        onClose={onClose}
        onAction={(ref) => ctx.handlers.onAction(ref)}
      >
        {renderChildren(ctx, node.children)}
      </DialogHost>
    );
  },
  Image: (ctx, node, props) => {
    const resolved = resolveImageSource(props['source'], ctx.handlers.resolveArtifactImage);
    if (!resolved.ok) {
      return report(ctx, resolved.reason);
    }
    const w = mapImageSizePx(props['width'] as never);
    const h = mapImageSizePx(props['height'] as never);
    return (
      <img
        {...withId(node)}
        className="rui-image"
        src={resolved.src}
        alt={textOf(props['alt'])}
        width={w}
        height={h}
        decoding="async"
      />
    );
  },
  Link: (ctx, node, props) => {
    const href = typeof props['href'] === 'string' ? props['href'] : '';
    const label = textOf(props['label']);
    const external = props['external'] === true;
    // External links are never live anchors. Internal routes go through the host handler.
    if (external || !isInternalRoute(href)) {
      return (
        <Text {...withId(node)} color="secondary">
          {label}
        </Text>
      );
    }
    return (
      <Link
        {...withId(node)}
        label={label}
        // No href — host owns navigation (button-styled link).
        onClick={() => ctx.handlers.onNavigate(href)}
      >
        {label}
      </Link>
    );
  },
};

function renderNode(ctx: RenderCtx, node: UiNode, index: number): ReactNode {
  if (ctx.depth > MAX_TREE_DEPTH) {
    return report(ctx, `Tree depth exceeds ${MAX_TREE_DEPTH}`);
  }
  if (ctx.nodeCount > MAX_NODE_COUNT) {
    return report(ctx, `Node count exceeds ${MAX_NODE_COUNT}`);
  }
  ctx.nodeCount += 1;

  const filtered = filterNodeProps(node.type, node.props);
  if (!filtered.ok) {
    return report(ctx, filtered.reason);
  }

  const renderer = RENDERERS[filtered.type];
  const key = node.id ?? `${ctx.path}-${index}`;
  return <Fragment key={key}>{renderer(ctx, node, filtered.props)}</Fragment>;
}

export function RemoteUiRenderer({
  tree,
  handlers,
  skipValidate = false,
  onReport,
}: RemoteUiRendererProps) {
  const errorsRef = useRef<{ path: string; message: string }[]>([]);

  const content = useMemo(() => {
    const errors: { path: string; message: string }[] = [];
    if (!skipValidate) {
      const metrics = measureTree(tree);
      if (metrics.depth > MAX_TREE_DEPTH || metrics.nodeCount > MAX_NODE_COUNT) {
        errors.push({
          path: '$',
          message: `Tree exceeds limits (depth=${metrics.depth}, nodes=${metrics.nodeCount})`,
        });
        onReport?.({ errors });
        return <SafeErrorPlaceholder message={errors[0]!.message} />;
      }
      const validation = validateUiTree(tree);
      if (!validation.ok) {
        // Still attempt a best-effort render of known-safe subtrees? Spec: reject.
        // We render an error for the root and do not walk unsafe trees.
        const msg = validation.diagnostics[0]?.message ?? 'Invalid UI tree';
        errors.push({ path: validation.diagnostics[0]?.path ?? '$', message: msg });
        onReport?.({ errors });
        return <SafeErrorPlaceholder message={msg} />;
      }
    }

    const ctx: RenderCtx = {
      handlers,
      path: '$',
      errors,
      depth: 1,
      nodeCount: 0,
    };
    const rendered = renderNode(ctx, tree, 0);
    errorsRef.current = errors;
    onReport?.({ errors });
    return rendered;
  }, [tree, handlers, skipValidate, onReport]);

  return (
    <div className="rui-root" data-rui-host="true">
      {content}
    </div>
  );
}

/** Exported for tests — the closed allowlist of renderable component types. */
export const HOST_RENDERER_ALLOWLIST: ReadonlySet<string> = new Set(
  Object.keys(RENDERERS) as ComponentType[],
);
