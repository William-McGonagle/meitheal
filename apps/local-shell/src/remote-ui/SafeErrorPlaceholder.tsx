import { Text } from '@astryxdesign/core/Text';

export function SafeErrorPlaceholder({ message }: { message: string }) {
  return (
    <div className="rui-error" role="alert" data-rui-error="true">
      <Text type="supporting" color="secondary">
        {message}
      </Text>
    </div>
  );
}
