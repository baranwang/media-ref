import { Checkbox } from "@media-ref/ui/components/checkbox";
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldLabel,
  FieldTitle,
} from "@media-ref/ui/components/field";

/**
 * The permissions of an API key: read is always on, submit is the choice. Used when creating a
 * key and on the MCP OAuth consent page, whose grant is an API key. `name` puts the submit
 * checkbox into a native form post. The review checkbox shows only when `onCanReviewChange` is
 * given, which the API keys page does for reviewers and owners.
 */
export function KeyPermissionsField({
  canSubmit,
  onCanSubmitChange,
  canReview = false,
  onCanReviewChange,
  name,
}: {
  canSubmit: boolean;
  onCanSubmitChange: (canSubmit: boolean) => void;
  canReview?: boolean;
  onCanReviewChange?: (canReview: boolean) => void;
  name?: string;
}) {
  return (
    <Field>
      <FieldLabel>权限</FieldLabel>
      <div className="flex flex-col gap-3 rounded-lg border border-border/70 bg-background/50 p-3">
        <Field orientation="horizontal">
          <Checkbox checked disabled />
          <FieldContent>
            <FieldTitle>查询媒体</FieldTitle>
            <FieldDescription>查媒体在哪个平台、对应第几集</FieldDescription>
          </FieldContent>
        </Field>
        <Field orientation="horizontal">
          <Checkbox
            id="perm-submit"
            name={name}
            checked={canSubmit}
            onCheckedChange={(checked) => onCanSubmitChange(Boolean(checked))}
          />
          <FieldContent>
            <FieldLabel htmlFor="perm-submit" className="cursor-pointer">
              提交变更单
            </FieldLabel>
            <FieldDescription>让脚本替你提交变更单，补充或修正集数</FieldDescription>
          </FieldContent>
        </Field>
        {onCanReviewChange && (
          <Field orientation="horizontal">
            <Checkbox
              id="perm-review"
              checked={canReview}
              onCheckedChange={(checked) => onCanReviewChange(Boolean(checked))}
            />
            <FieldContent>
              <FieldLabel htmlFor="perm-review" className="cursor-pointer">
                调用审核接口
              </FieldLabel>
              <FieldDescription>
                让脚本以你的审核员身份调用合并媒体、切换基准等接口；你不再是审核员时自动失效
              </FieldDescription>
            </FieldContent>
          </Field>
        )}
      </div>
    </Field>
  );
}
