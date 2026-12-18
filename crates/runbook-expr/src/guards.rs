//! Syntax-only view of how a template reads step outputs, for publish-time
//! warnings about steps that may be skipped. Never consulted at runtime.
use crate::StaticDependency;
use cel_core::types::{BinaryOp, Expr, SpannedExpr};

/// One read of `steps.<step>.outputs` in a template.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StepOutputRead {
    pub step: String,
    /// The read is (inside) the left operand of `??`, so a missing value
    /// takes the default.
    pub defaulted: bool,
    /// What decides whether the read is evaluated at all: the conditions of
    /// enclosing `?:` branches and the other operand of each enclosing
    /// `&&` and `||`.
    pub guards: Vec<StaticDependency>,
}

/// Every `steps.<id>.outputs` read in a template's expressions. A template
/// that does not parse has none (compilation reports it separately).
pub fn step_output_reads(source: &str) -> Vec<StepOutputRead> {
    let mut reads = Vec::new();
    let _ = crate::template::visit_expressions(source, |span| {
        let expr = crate::compile::parse_expression(&source[span])?;
        crate::profile::validate_parsed(&expr)?;
        walk(&expr, false, &mut Vec::new(), &mut reads);
        Ok(())
    });
    reads
}

/// The roots and first members every expression in a template mentions.
pub fn template_dependencies(source: &str) -> Vec<StaticDependency> {
    let mut found = Vec::new();
    let _ = crate::template::visit_expressions(source, |span| {
        let expr = crate::compile::parse_expression(&source[span])?;
        crate::profile::validate_parsed(&expr)?;
        for dependency in crate::metadata::dependencies(&expr) {
            if !found.contains(&dependency) {
                found.push(dependency);
            }
        }
        Ok(())
    });
    found
}

/// `steps.<id>.outputs`, the record a skipped step leaves empty.
fn outputs_of(node: &SpannedExpr) -> Option<&str> {
    let Expr::Member {
        expr, field: name, ..
    } = &node.node
    else {
        return None;
    };
    let Expr::Member {
        expr: root, field, ..
    } = &expr.node
    else {
        return None;
    };
    (name == "outputs" && matches!(&root.node, Expr::Ident(r) if r == "steps"))
        .then_some(field.as_str())
}

// Recursion is bounded by validate_parsed (depth 32, 256 nodes).
fn walk(
    node: &SpannedExpr,
    defaulted: bool,
    guards: &mut Vec<StaticDependency>,
    reads: &mut Vec<StepOutputRead>,
) {
    if let Some(step) = outputs_of(node) {
        reads.push(StepOutputRead {
            step: step.into(),
            defaulted,
            guards: guards.clone(),
        });
        return;
    }
    let guarded = |child: &SpannedExpr,
                   condition: &SpannedExpr,
                   guards: &mut Vec<StaticDependency>,
                   reads: &mut Vec<StepOutputRead>| {
        let depth = guards.len();
        guards.extend(crate::metadata::dependencies(condition));
        walk(child, defaulted, guards, reads);
        guards.truncate(depth);
    };
    match &node.node {
        Expr::Binary {
            op: BinaryOp::Coalesce,
            left,
            right,
        } => {
            walk(left, true, guards, reads);
            walk(right, defaulted, guards, reads);
        }
        Expr::Binary {
            op: BinaryOp::And | BinaryOp::Or,
            left,
            right,
        } => {
            guarded(left, right, guards, reads);
            guarded(right, left, guards, reads);
        }
        Expr::Binary { left, right, .. } => {
            walk(left, defaulted, guards, reads);
            walk(right, defaulted, guards, reads);
        }
        Expr::Ternary {
            cond,
            then_expr,
            else_expr,
        } => {
            walk(cond, defaulted, guards, reads);
            guarded(then_expr, cond, guards, reads);
            guarded(else_expr, cond, guards, reads);
        }
        Expr::Unary { expr, .. } | Expr::Member { expr, .. } => {
            walk(expr, defaulted, guards, reads)
        }
        Expr::Index { expr, index, .. } => {
            walk(expr, defaulted, guards, reads);
            walk(index, defaulted, guards, reads);
        }
        Expr::Call { args, .. } => {
            for arg in args {
                walk(arg, defaulted, guards, reads);
            }
        }
        Expr::Comprehension(data) => {
            walk(&data.iter_range, defaulted, guards, reads);
            walk(&data.loop_step, defaulted, guards, reads);
        }
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dep(root: &str, member: &str) -> StaticDependency {
        StaticDependency {
            root: root.into(),
            member: Some(member.into()),
        }
    }

    #[test]
    fn reads_record_defaults_and_guards() {
        let read = |step: &str, defaulted, guards: Vec<StaticDependency>| StepOutputRead {
            step: step.into(),
            defaulted,
            guards,
        };
        assert_eq!(
            step_output_reads("Reply: ${{ steps.reply.outputs.ts }}"),
            [read("reply", false, vec![])]
        );
        assert_eq!(
            step_output_reads("${{ steps.reply.outputs.ts ?? '' }}"),
            [read("reply", true, vec![])]
        );
        assert_eq!(
            step_output_reads(
                "${{ steps.dedupe.outputs.is_new ? steps.investigate.outputs.text : '' }}"
            ),
            [
                read("dedupe", false, vec![]),
                read("investigate", false, vec![dep("steps", "dedupe")]),
            ]
        );
        assert_eq!(
            step_output_reads("${{ inputs.force && steps.x.outputs.ok }}"),
            [read("x", false, vec![dep("inputs", "force")])]
        );
        // A step's status and verdict are always present: not output reads.
        assert!(step_output_reads("${{ steps.x.status == 'skipped' }}").is_empty());
        assert!(step_output_reads("${{ not valid").is_empty());
    }

    #[test]
    fn template_dependencies_cover_every_expression() {
        assert_eq!(
            template_dependencies("${{ steps.a.outputs.x }} and ${{ inputs.b }}"),
            [dep("steps", "a"), dep("inputs", "b")]
        );
    }
}
