//! HTML tree differ: turns two renders of a component into DOM patches.
//!
//! # How it works
//!
//! Both renders are parsed with html5ever (through `scraper`) as a fragment
//! in `<body>` context, the same way the browser parsed the page, so implied
//! elements such as `<tbody>` exist on both sides. The first element of the
//! fragment is the component root (the element carrying `data-livets-id`).
//! The two trees are then compared recursively.
//!
//! A render always has exactly one root: when a component's `render()`
//! returns several top-level elements, or text, the server wraps it in
//! `<div data-livets-id=… data-livets-root style="display:contents">`, so
//! every top-level node is a child of the root and gets a normal path
//! (`"0"`, `"1"`, ...). A switch between one element and the wrapper is a
//! root tag/shape change, which replaces the root (`["e", "", html]`).
//!
//! # Addressing
//!
//! A target is the path of element-child indices from the component root,
//! joined by `.`: `""` is the root, `"2.0"` is `root.children[2].children[0]`.
//! Only element children count (`Element.children` on the client); text,
//! whitespace and comment nodes are never part of a path. No attributes are
//! injected into the HTML for addressing.
//!
//! # Wire format (protocol v2, see [`DomPatch::to_wire`])
//!
//! | op  | shape                          | meaning                                        |
//! |-----|--------------------------------|------------------------------------------------|
//! | `t` | `["t", target, text]`          | set `textContent` (text is entity-decoded)     |
//! | `a` | `["a", target, attr, value]`   | set attribute (value is entity-decoded)        |
//! | `r` | `["r", target, attr]`          | remove attribute                               |
//! | `h` | `["h", target, html]`          | set `innerHTML`                                |
//! | `e` | `["e", target, html]`          | replace element (`outerHTML`)                  |
//! | `i` | `["i", parent, index, html]`   | insert element so it becomes child `index`    |
//! | `x` | `["x", target]`                | remove element                                 |
//! | `m` | `["m", parent, from, to]`      | move child `from` so it ends up at index `to` |
//!
//! The client keeps live form state in sync: `a`/`r` of `value`, `checked`
//! and `selected` also set the matching DOM property, and `t` on a
//! `<textarea>` sets its value, except on the focused element when the user
//! has edited it since the last render.
//!
//! # Ordering rule
//!
//! Patches are applied in the order emitted, and every path is resolved
//! against the DOM as it is at that moment. The differ walks the tree
//! top-down (pre-order). For each element it emits, in this order:
//!
//! 1. its own attribute patches (or one `t`/`h`/`e` that covers it),
//! 2. the structural patches for its element children: first every removal
//!    (`x`) in *descending* old index, then inserts (`i`) and moves (`m`) in
//!    *ascending* new index; after these the child list has the new shape,
//! 3. the patches for each kept child, recursively, in new-index order.
//!
//! Since a parent's child list is final before anything inside a child is
//! touched, and a patch never changes anything outside its own subtree,
//! every descendant is addressed by its path in the *new* tree.
//!
//! # Matching children
//!
//! Children are matched by key: the `ts-key` attribute, else `id`, else an
//! implicit key of (tag, n-th unkeyed child with that tag). The implicit key
//! makes a conditional `<p>` before a `<ul>` an insert rather than a cascade
//! of changes. Leftover unkeyed children at the same index are paired up and
//! diffed (a tag change there becomes `e`). If nothing matches at all, the
//! parent gets one `h`. Elements that mix non-whitespace text with element
//! children are diffed child by child when their text and shape are
//! unchanged, otherwise they get one `h`.
//!
//! # Ignore regions
//!
//! An element rendered with `ts-update="ignore"` on both sides owns its
//! children: no patch is ever emitted inside it, so DOM that client-side
//! code (a hook, a chart library) created there survives every re-render.
//! The element's own attributes are still diffed and patched. It still takes
//! part in its parent's child matching like any other element, so give it a
//! stable `id` or `ts-key`; sibling paths are unaffected. If the element
//! gains or loses `ts-update="ignore"` between renders, or its tag changes,
//! it is replaced whole (`e`). A replacement of an *ancestor* (`e`, or `h`
//! when the ancestor's shape changed) re-creates it from the new render too.

use crate::types::*;
use scraper::{ElementRef, Html, Node};
use std::collections::HashMap;

/// Attribute that gives a list item a stable identity across renders.
pub const KEY_ATTR: &str = "ts-key";

/// Attribute that controls how an element's children are updated.
pub const UPDATE_ATTR: &str = "ts-update";

/// Whether `el` is an ignore region (`ts-update="ignore"`).
fn is_ignored(el: ElementRef) -> bool {
    el.value()
        .attr(UPDATE_ATTR)
        .is_some_and(|v| v.trim().eq_ignore_ascii_case("ignore"))
}

/// HTML differ that produces path-addressed [`DomPatch`]es.
pub struct HtmlDiffer;

/// A child node that matters for diffing.
#[derive(Clone, Copy)]
enum Child<'a> {
    El(ElementRef<'a>),
    Text(&'a str),
}

impl HtmlDiffer {
    pub fn new() -> Self {
        Self
    }

    /// Compares two renders of a component and returns the patches that turn
    /// the old DOM into the new one. See the module docs for the semantics.
    pub fn diff(&self, old_html: &str, new_html: &str) -> Result<Vec<DomPatch>> {
        let mut out = Vec::new();
        if old_html == new_html {
            return Ok(out);
        }

        let old_doc = Html::parse_fragment(old_html);
        let new_doc = Html::parse_fragment(new_html);
        let old_top = significant_children(old_doc.root_element());
        let new_top = significant_children(new_doc.root_element());

        let old_root = first_element(&old_top);
        let new_root = first_element(&new_top);

        match (old_root, new_root) {
            (Some(o), Some(n)) => diff_element(o, n, String::new(), &mut out),
            (None, Some(n)) => out.push(DomPatch::ReplaceElement {
                target: String::new(),
                html: n.html(),
            }),
            (Some(_), None) => {
                return Err(LiveTSError::HtmlParsingError(
                    "new render has no root element".to_string(),
                ))
            }
            (None, None) => {}
        }

        // Anything outside the root element cannot be addressed from the root.
        if !same_nodes_outside_root(&old_top, &new_top) {
            // The server wraps multi-root renders, so this only happens when
            // the differ is fed HTML that did not come from LiveView._render().
            tracing::warn!(
                "component render has top-level content outside its root element; \
                 changes there are not patched (render one root element, or let \
                 the server wrap the output)"
            );
        }

        Ok(out)
    }
}

impl Default for HtmlDiffer {
    fn default() -> Self {
        Self::new()
    }
}

fn first_element<'a>(nodes: &[Child<'a>]) -> Option<ElementRef<'a>> {
    nodes.iter().find_map(|c| match c {
        Child::El(e) => Some(*e),
        Child::Text(_) => None,
    })
}

/// Compares the top-level nodes that are not the root element.
fn same_nodes_outside_root(old: &[Child], new: &[Child]) -> bool {
    fn rest(nodes: &[Child]) -> Vec<String> {
        let mut seen_root = false;
        nodes
            .iter()
            .filter_map(|c| match c {
                Child::El(_) if !seen_root => {
                    seen_root = true;
                    None
                }
                Child::El(e) => Some(e.html()),
                Child::Text(t) => Some(t.to_string()),
            })
            .collect()
    }
    rest(old) == rest(new)
}

/// Element children and non-whitespace text children; comments, whitespace
/// and other node types are skipped.
fn significant_children(el: ElementRef) -> Vec<Child> {
    el.children()
        .filter_map(|n| match n.value() {
            Node::Element(_) => ElementRef::wrap(n).map(Child::El),
            Node::Text(t) => {
                let s: &str = t;
                if s.trim().is_empty() {
                    None
                } else {
                    Some(Child::Text(s))
                }
            }
            _ => None,
        })
        .collect()
}

fn child_path(parent: &str, index: usize) -> String {
    if parent.is_empty() {
        index.to_string()
    } else {
        format!("{}.{}", parent, index)
    }
}

fn diff_element(old: ElementRef, new: ElementRef, path: String, out: &mut Vec<DomPatch>) {
    let ignored = is_ignored(new);
    if old.value().name() != new.value().name() || is_ignored(old) != ignored {
        out.push(DomPatch::ReplaceElement {
            target: path,
            html: new.html(),
        });
        return;
    }
    diff_attributes(old, new, &path, out);
    if !ignored {
        diff_children(old, new, path, out);
    }
}

fn diff_attributes(old: ElementRef, new: ElementRef, path: &str, out: &mut Vec<DomPatch>) {
    let old_el = old.value();
    let new_el = new.value();
    for (name, value) in new_el.attrs() {
        if old_el.attr(name) != Some(value) {
            out.push(DomPatch::SetAttribute {
                target: path.to_string(),
                attr: name.to_string(),
                value: value.to_string(),
            });
        }
    }
    for (name, _) in old_el.attrs() {
        if new_el.attr(name).is_none() {
            out.push(DomPatch::RemoveAttribute {
                target: path.to_string(),
                attr: name.to_string(),
            });
        }
    }
}

fn diff_children(old: ElementRef, new: ElementRef, path: String, out: &mut Vec<DomPatch>) {
    let old_kids = significant_children(old);
    let new_kids = significant_children(new);
    let has_el = |k: &[Child]| k.iter().any(|c| matches!(c, Child::El(_)));
    let has_text = |k: &[Child]| k.iter().any(|c| matches!(c, Child::Text(_)));

    if !has_el(&old_kids) && !has_el(&new_kids) {
        // Text-only (or empty) on both sides.
        let old_text = concat_text(&old_kids);
        let new_text = concat_text(&new_kids);
        if old_text != new_text {
            out.push(DomPatch::SetText {
                target: path,
                text: new_text,
            });
        }
    } else if !has_text(&old_kids) && !has_text(&new_kids) {
        let old_els = elements(&old_kids);
        let new_els = elements(&new_kids);
        diff_child_list(&old_els, &new_els, new, path, out);
    } else if same_mixed_shape(&old_kids, &new_kids) {
        // Text is unchanged and in the same places: recurse into elements.
        let pairs = old_kids.iter().zip(new_kids.iter());
        let mut index = 0;
        for (o, n) in pairs {
            if let (Child::El(o), Child::El(n)) = (o, n) {
                diff_element(*o, *n, child_path(&path, index), out);
                index += 1;
            }
        }
    } else {
        out.push(DomPatch::SetInnerHtml {
            target: path,
            html: new.inner_html(),
        });
    }
}

fn concat_text(kids: &[Child]) -> String {
    kids.iter()
        .filter_map(|c| match c {
            Child::Text(t) => Some(*t),
            Child::El(_) => None,
        })
        .collect()
}

fn elements<'a>(kids: &[Child<'a>]) -> Vec<ElementRef<'a>> {
    kids.iter()
        .filter_map(|c| match c {
            Child::El(e) => Some(*e),
            Child::Text(_) => None,
        })
        .collect()
}

fn same_mixed_shape(old: &[Child], new: &[Child]) -> bool {
    old.len() == new.len()
        && old.iter().zip(new.iter()).all(|pair| match pair {
            (Child::Text(a), Child::Text(b)) => a == b,
            (Child::El(_), Child::El(_)) => true,
            _ => false,
        })
}

/// Key used to match a child across renders, and whether it is explicit.
fn child_keys(els: &[ElementRef]) -> Vec<(String, bool)> {
    let mut counters: HashMap<&str, usize> = HashMap::new();
    els.iter()
        .map(|e| {
            let el = e.value();
            let tag = el.name();
            match el.attr(KEY_ATTR).or_else(|| el.attr("id")) {
                Some(k) => (format!("k\u{0}{}\u{0}{}", tag, k), true),
                None => {
                    let n = counters.entry(tag).or_insert(0);
                    let key = format!("u\u{0}{}\u{0}{}", tag, n);
                    *n += 1;
                    (key, false)
                }
            }
        })
        .collect()
}

fn diff_child_list(
    old: &[ElementRef],
    new: &[ElementRef],
    new_parent: ElementRef,
    path: String,
    out: &mut Vec<DomPatch>,
) {
    let old_keys = child_keys(old);
    let new_keys = child_keys(new);

    // First occurrence wins on duplicate keys; later duplicates stay unmatched.
    let mut old_by_key: HashMap<&str, usize> = HashMap::with_capacity(old.len());
    for (i, (k, _)) in old_keys.iter().enumerate() {
        old_by_key.entry(k.as_str()).or_insert(i);
    }

    let mut old_taken = vec![false; old.len()];
    let mut new_match: Vec<Option<usize>> = vec![None; new.len()];
    for (j, (k, _)) in new_keys.iter().enumerate() {
        if let Some(&i) = old_by_key.get(k.as_str()) {
            if !old_taken[i] {
                old_taken[i] = true;
                new_match[j] = Some(i);
            }
        }
    }
    // Pair leftover unkeyed children that sit at the same index.
    for j in 0..new.len().min(old.len()) {
        if new_match[j].is_none() && !old_taken[j] && !old_keys[j].1 && !new_keys[j].1 {
            old_taken[j] = true;
            new_match[j] = Some(j);
        }
    }

    if new_match.iter().all(Option::is_none) {
        if !old.is_empty() || !new.is_empty() {
            out.push(DomPatch::SetInnerHtml {
                target: path,
                html: new_parent.inner_html(),
            });
        }
        return;
    }

    // 1. Removals, highest index first so lower indices stay valid.
    for i in (0..old.len()).rev() {
        if !old_taken[i] {
            out.push(DomPatch::RemoveElement {
                target: child_path(&path, i),
            });
        }
    }

    // 2. Inserts and moves in ascending new index. `current` mirrors the
    //    client's child list: Some(old index) or None for inserted nodes.
    let mut current: Vec<Option<usize>> =
        (0..old.len()).filter(|&i| old_taken[i]).map(Some).collect();
    for (j, m) in new_match.iter().enumerate() {
        match m {
            Some(i) => {
                let from = j + current[j..]
                    .iter()
                    .position(|c| *c == Some(*i))
                    .expect("matched child is present");
                if from != j {
                    out.push(DomPatch::MoveChild {
                        parent: path.clone(),
                        from,
                        to: j,
                    });
                    let moved = current.remove(from);
                    current.insert(j, moved);
                }
            }
            None => {
                out.push(DomPatch::InsertChild {
                    parent: path.clone(),
                    index: j,
                    html: new[j].html(),
                });
                current.insert(j, None);
            }
        }
    }

    // 3. Recurse into kept children, addressed by their new index.
    for (j, m) in new_match.iter().enumerate() {
        if let Some(i) = m {
            diff_element(old[*i], new[j], child_path(&path, j), out);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;

    fn diff(old: &str, new: &str) -> Vec<DomPatch> {
        HtmlDiffer::new().diff(old, new).unwrap()
    }

    // ----- A tiny in-memory DOM to apply patches to -------------------------

    #[derive(Debug, Clone, PartialEq)]
    enum VNode {
        El {
            tag: String,
            attrs: BTreeMap<String, String>,
            kids: Vec<VNode>,
        },
        Text(String),
    }

    fn to_vnode(el: ElementRef) -> VNode {
        let attrs = el
            .value()
            .attrs()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect();
        VNode::El {
            tag: el.value().name().to_string(),
            attrs,
            kids: normalize_kids(el),
        }
    }

    /// Children without whitespace-only text or comments, with adjacent text
    /// merged; mirrors what the differ considers significant.
    fn normalize_kids(el: ElementRef) -> Vec<VNode> {
        let mut kids: Vec<VNode> = Vec::new();
        for c in significant_children(el) {
            match c {
                Child::El(e) => kids.push(to_vnode(e)),
                Child::Text(t) => {
                    if let Some(VNode::Text(prev)) = kids.last_mut() {
                        prev.push_str(t);
                    } else {
                        kids.push(VNode::Text(t.to_string()));
                    }
                }
            }
        }
        kids
    }

    /// Parses `html` the way `innerHTML`/`insertAdjacentHTML` do: as a
    /// fragment in the context of the element it is inserted into.
    fn parse_nodes(html: &str, context: &str) -> Vec<VNode> {
        use html5ever::tendril::TendrilSink;
        use html5ever::{LocalName, Namespace, QualName};
        let doc = html5ever::driver::parse_fragment(
            Html::new_fragment(),
            Default::default(),
            QualName::new(
                None,
                Namespace::from("http://www.w3.org/1999/xhtml"),
                LocalName::from(context),
            ),
            Vec::new(),
        )
        .one(html);
        normalize_kids(doc.root_element())
    }

    fn parse_root(html: &str, context: &str) -> VNode {
        parse_nodes(html, context)
            .into_iter()
            .find(|n| matches!(n, VNode::El { .. }))
            .expect("root element")
    }

    fn tag_of(n: &VNode) -> String {
        match n {
            VNode::El { tag, .. } => tag.clone(),
            VNode::Text(_) => panic!("text node has no tag"),
        }
    }

    fn kids_mut(n: &mut VNode) -> &mut Vec<VNode> {
        match n {
            VNode::El { kids, .. } => kids,
            VNode::Text(_) => panic!("text node has no children"),
        }
    }

    /// Position in `kids` of the `index`-th element child.
    fn element_pos(kids: &[VNode], index: usize) -> Option<usize> {
        kids.iter()
            .enumerate()
            .filter(|(_, k)| matches!(k, VNode::El { .. }))
            .nth(index)
            .map(|(p, _)| p)
    }

    fn resolve<'a>(root: &'a mut VNode, target: &str) -> &'a mut VNode {
        let mut node = root;
        if target.is_empty() {
            return node;
        }
        for part in target.split('.') {
            let idx: usize = part.parse().unwrap();
            let kids = kids_mut(node);
            let pos = element_pos(kids, idx)
                .unwrap_or_else(|| panic!("path {} does not resolve", target));
            node = &mut kids[pos];
        }
        node
    }

    fn split_parent(target: &str) -> (&str, usize) {
        match target.rfind('.') {
            Some(p) => (&target[..p], target[p + 1..].parse().unwrap()),
            None => ("", target.parse().unwrap()),
        }
    }

    fn apply(root: &mut VNode, patch: &DomPatch) {
        match patch {
            DomPatch::SetText { target, text } => {
                let kids = kids_mut(resolve(root, target));
                kids.clear();
                if !text.trim().is_empty() {
                    kids.push(VNode::Text(text.clone()));
                }
            }
            DomPatch::SetAttribute {
                target,
                attr,
                value,
            } => match resolve(root, target) {
                VNode::El { attrs, .. } => {
                    attrs.insert(attr.clone(), value.clone());
                }
                VNode::Text(_) => panic!("attr on text"),
            },
            DomPatch::RemoveAttribute { target, attr } => match resolve(root, target) {
                VNode::El { attrs, .. } => {
                    assert!(attrs.remove(attr).is_some(), "removed missing attr");
                }
                VNode::Text(_) => panic!("attr on text"),
            },
            DomPatch::SetInnerHtml { target, html } => {
                let node = resolve(root, target);
                let ctx = tag_of(node);
                *kids_mut(node) = parse_nodes(html, &ctx);
            }
            DomPatch::ReplaceElement { target, html } => {
                let ctx = if target.is_empty() {
                    "body".to_string()
                } else {
                    tag_of(resolve(root, split_parent(target).0))
                };
                *resolve(root, target) = parse_root(html, &ctx);
            }
            DomPatch::InsertChild {
                parent,
                index,
                html,
            } => {
                let node = resolve(root, parent);
                let ctx = tag_of(node);
                let kids = kids_mut(node);
                let pos = element_pos(kids, *index).unwrap_or(kids.len());
                let count = kids
                    .iter()
                    .filter(|k| matches!(k, VNode::El { .. }))
                    .count();
                assert!(*index <= count, "insert index out of range");
                kids.insert(pos, parse_root(html, &ctx));
            }
            DomPatch::RemoveElement { target } => {
                let (parent, idx) = split_parent(target);
                let kids = kids_mut(resolve(root, parent));
                let pos = element_pos(kids, idx).expect("remove target exists");
                kids.remove(pos);
            }
            DomPatch::MoveChild { parent, from, to } => {
                let kids = kids_mut(resolve(root, parent));
                let pos = element_pos(kids, *from).expect("move source exists");
                let node = kids.remove(pos);
                let dest = element_pos(kids, *to).unwrap_or(kids.len());
                kids.insert(dest, node);
            }
        }
    }

    /// Diffs, applies the patches to the old tree and checks it equals new.
    fn check_roundtrip(old: &str, new: &str) -> Vec<DomPatch> {
        let patches = diff(old, new);
        let mut tree = parse_root(old, "body");
        for p in &patches {
            apply(&mut tree, p);
        }
        assert_eq!(
            tree,
            parse_root(new, "body"),
            "patches {:#?} did not turn\n{}\ninto\n{}",
            patches,
            old,
            new
        );
        patches
    }

    fn wrap(inner: &str) -> String {
        format!(r#"<div data-livets-id="c1">{}</div>"#, inner)
    }

    // ----- Counter scenarios (kept from the previous differ) ----------------

    #[test]
    fn counter_text_change() {
        let p = check_roundtrip(
            &wrap(r#"<div class="text-green-600 font-bold text-4xl">5</div>"#),
            &wrap(r#"<div class="text-green-600 font-bold text-4xl">6</div>"#),
        );
        assert_eq!(
            p,
            vec![DomPatch::SetText {
                target: "0".into(),
                text: "6".into()
            }]
        );
    }

    #[test]
    fn counter_class_change() {
        let p = check_roundtrip(
            &wrap(r#"<div class="text-green-600 text-4xl">5</div>"#),
            &wrap(r#"<div class="text-red-600 text-4xl">5</div>"#),
        );
        assert_eq!(
            p,
            vec![DomPatch::SetAttribute {
                target: "0".into(),
                attr: "class".into(),
                value: "text-red-600 text-4xl".into()
            }]
        );
    }

    #[test]
    fn counter_full_scenario() {
        let old = r#"
            <div data-livets-id="c1" class="p-4">
                <div class="text-center mb-6">
                    <div class="text-green-600 font-bold text-4xl">5</div>
                    <p class="text-gray-600 mt-2">Current count</p>
                </div>
                <div class="flex gap-3">
                    <button ts-on:click="decrement" class="bg-red-500">-1</button>
                    <button ts-on:click="increment" class="bg-blue-500">+1</button>
                </div>
            </div>"#;
        let new = r#"
            <div data-livets-id="c1" class="p-4">
                <div class="text-center mb-6">
                    <div class="text-red-600 font-bold text-4xl">-42</div>
                    <p class="text-gray-600 mt-2">Current count</p>
                </div>
                <div class="flex gap-3">
                    <button ts-on:click="decrement" class="bg-red-500">-1</button>
                    <button ts-on:click="increment" class="bg-blue-500">+1</button>
                </div>
            </div>"#;
        let p = check_roundtrip(old, new);
        assert_eq!(
            p,
            vec![
                DomPatch::SetAttribute {
                    target: "0.0".into(),
                    attr: "class".into(),
                    value: "text-red-600 font-bold text-4xl".into()
                },
                DomPatch::SetText {
                    target: "0.0".into(),
                    text: "-42".into()
                },
            ]
        );
    }

    #[test]
    fn plain_span_without_class_updates() {
        let p = check_roundtrip(
            &wrap("<p>Count: <span>1</span></p>"),
            &wrap("<p>Count: <span>2</span></p>"),
        );
        assert_eq!(
            p,
            vec![DomPatch::SetText {
                target: "0.0".into(),
                text: "2".into()
            }]
        );
    }

    // ----- No-op cases --------------------------------------------------------

    #[test]
    fn identical_gives_no_patches() {
        let html = wrap("<ul><li>a</li><li>b</li></ul>");
        assert!(diff(&html, &html).is_empty());
    }

    #[test]
    fn whitespace_only_differences_give_no_patches() {
        let old = "<div data-livets-id=\"c1\"><ul><li>a</li><li>b</li></ul><!-- x --></div>";
        let new = "<div data-livets-id=\"c1\">\n  <ul>\n    <li>a</li>\n    <li>b</li>\n  </ul>\n</div>\n";
        assert!(diff(old, new).is_empty());
    }

    #[test]
    fn equivalent_entity_spellings_give_no_patches() {
        assert!(diff(&wrap("<p>a &amp; b</p>"), &wrap("<p>a &#38; b</p>")).is_empty());
    }

    // ----- Entity decoding ------------------------------------------------------

    #[test]
    fn text_is_entity_decoded() {
        let p = check_roundtrip(
            &wrap("<p>x</p>"),
            &wrap("<p>a &amp; b &lt;c&gt; &quot;d&quot; | e</p>"),
        );
        assert_eq!(
            p,
            vec![DomPatch::SetText {
                target: "0".into(),
                text: "a & b <c> \"d\" | e".into()
            }]
        );
    }

    #[test]
    fn attribute_value_is_entity_decoded() {
        let p = check_roundtrip(
            &wrap(r#"<a href="/a">x</a>"#),
            &wrap(r#"<a href="/a?x=1&amp;y=&quot;2&quot;">x</a>"#),
        );
        assert_eq!(
            p,
            vec![DomPatch::SetAttribute {
                target: "0".into(),
                attr: "href".into(),
                value: "/a?x=1&y=\"2\"".into()
            }]
        );
    }

    // ----- Attributes -------------------------------------------------------

    #[test]
    fn attribute_add_change_remove() {
        let p = check_roundtrip(
            &wrap(r#"<button>go</button><a href="/old">link</a><input disabled>"#),
            &wrap(r#"<button disabled>go</button><a href="/new">link</a><input>"#),
        );
        assert_eq!(
            p,
            vec![
                DomPatch::SetAttribute {
                    target: "0".into(),
                    attr: "disabled".into(),
                    value: "".into()
                },
                DomPatch::SetAttribute {
                    target: "1".into(),
                    attr: "href".into(),
                    value: "/new".into()
                },
                DomPatch::RemoveAttribute {
                    target: "2".into(),
                    attr: "disabled".into()
                },
            ]
        );
    }

    #[test]
    fn root_attribute_change_targets_root() {
        let p = check_roundtrip(
            r#"<div data-livets-id="c1" class="a">x</div>"#,
            r#"<div data-livets-id="c1" class="b">x</div>"#,
        );
        assert_eq!(
            p,
            vec![DomPatch::SetAttribute {
                target: "".into(),
                attr: "class".into(),
                value: "b".into()
            }]
        );
    }

    #[test]
    fn form_value_and_checked() {
        let p = check_roundtrip(
            &wrap(r#"<input value="a"><input type="checkbox" checked>"#),
            &wrap(r#"<input value="ab"><input type="checkbox">"#),
        );
        assert_eq!(p.len(), 2);
    }

    // ----- Structure ----------------------------------------------------------

    #[test]
    fn nested_text_change() {
        let p = check_roundtrip(
            &wrap("<section><div><ul><li><b>a</b></li></ul></div></section>"),
            &wrap("<section><div><ul><li><b>b</b></li></ul></div></section>"),
        );
        assert_eq!(
            p,
            vec![DomPatch::SetText {
                target: "0.0.0.0.0".into(),
                text: "b".into()
            }]
        );
    }

    #[test]
    fn tag_change_replaces_element() {
        let p = check_roundtrip(&wrap("<span>a</span><i>z</i>"), &wrap("<p>a</p><i>z</i>"));
        assert_eq!(
            p,
            vec![DomPatch::ReplaceElement {
                target: "0".into(),
                html: "<p>a</p>".into()
            }]
        );
    }

    #[test]
    fn root_tag_change_replaces_root() {
        let p = check_roundtrip(
            r#"<div data-livets-id="c1">x</div>"#,
            r#"<section data-livets-id="c1">x</section>"#,
        );
        assert!(matches!(&p[..], [DomPatch::ReplaceElement { target, .. }] if target.is_empty()));
    }

    /// The container the server puts around a render that is not one element.
    fn fragment(inner: &str) -> String {
        format!(
            r#"<div data-livets-id="c1" data-livets-root style="display:contents">{}</div>"#,
            inner
        )
    }

    #[test]
    fn multi_root_wrapper_updates_every_top_level_element() {
        let p = check_roundtrip(
            &fragment("<nav><span>Home</span></nav>\n<main><p>0</p></main>"),
            &fragment("<nav><span>About</span></nav>\n<main><p>1</p></main>"),
        );
        assert_eq!(
            p,
            vec![
                DomPatch::SetText {
                    target: "0.0".into(),
                    text: "About".into()
                },
                DomPatch::SetText {
                    target: "1.0".into(),
                    text: "1".into()
                },
            ]
        );
    }

    #[test]
    fn multi_root_wrapper_root_count_changes() {
        // A conditional third root is a plain insert/remove under the wrapper.
        let two = fragment("<nav>n</nav><main>m</main>");
        let three = fragment("<nav>n</nav><main>m</main><footer>f</footer>");
        let p = check_roundtrip(&two, &three);
        assert!(
            matches!(&p[..], [DomPatch::InsertChild { parent, index: 2, .. }] if parent.is_empty())
        );
        let p = check_roundtrip(&three, &two);
        assert!(matches!(&p[..], [DomPatch::RemoveElement { target }] if target == "2"));
    }

    #[test]
    fn switching_between_single_root_and_wrapper_replaces_the_root() {
        let single = r#"<nav data-livets-id="c1">n</nav>"#;
        let multi = fragment("<nav>n</nav><main>m</main>");
        for (old, new) in [(single, multi.as_str()), (multi.as_str(), single)] {
            let p = check_roundtrip(old, new);
            assert!(
                matches!(&p[..], [DomPatch::ReplaceElement { target, html }]
                    if target.is_empty() && html.contains(r#"data-livets-id="c1""#)),
                "{:?}",
                p
            );
        }
    }

    #[test]
    fn text_only_wrapper_updates_text() {
        let p = check_roundtrip(&fragment("3 items"), &fragment("4 items"));
        assert_eq!(
            p,
            vec![DomPatch::SetText {
                target: "".into(),
                text: "4 items".into()
            }]
        );
    }

    #[test]
    fn unwrapped_second_root_is_not_patched() {
        // Why the server wraps: without a common root, nothing after the
        // first element can be addressed.
        let p = diff(
            r#"<nav data-livets-id="c1">n</nav><main>0</main>"#,
            r#"<nav data-livets-id="c1">n</nav><main>1</main>"#,
        );
        assert!(p.is_empty());
    }

    #[test]
    fn conditional_block_appears_and_disappears() {
        let without = wrap("<h1>T</h1><ul><li>a</li></ul><footer>f</footer>");
        let with = wrap("<h1>T</h1><p class=\"err\">Oops</p><ul><li>a</li></ul><footer>f</footer>");
        let p = check_roundtrip(&without, &with);
        assert_eq!(
            p,
            vec![DomPatch::InsertChild {
                parent: "".into(),
                index: 1,
                html: "<p class=\"err\">Oops</p>".into()
            }]
        );
        let p = check_roundtrip(&with, &without);
        assert_eq!(p, vec![DomPatch::RemoveElement { target: "1".into() }]);
    }

    #[test]
    fn conditional_swap_same_position_replaces() {
        let p = check_roundtrip(
            &wrap("<h1>T</h1><p>on</p><footer>f</footer>"),
            &wrap("<h1>T</h1><span>off</span><footer>f</footer>"),
        );
        // Unkeyed leftovers at the same index are paired and replaced.
        assert_eq!(
            p,
            vec![DomPatch::ReplaceElement {
                target: "1".into(),
                html: "<span>off</span>".into()
            }]
        );
    }

    fn list(items: &[&str], keyed: bool) -> String {
        let lis: String = items
            .iter()
            .map(|i| {
                if keyed {
                    format!(r#"<li ts-key="{0}">{0}</li>"#, i)
                } else {
                    format!("<li>{}</li>", i)
                }
            })
            .collect();
        wrap(&format!("<ul>{}</ul>", lis))
    }

    #[test]
    fn unkeyed_list_append() {
        let p = check_roundtrip(&list(&["a", "b"], false), &list(&["a", "b", "c"], false));
        assert_eq!(
            p,
            vec![DomPatch::InsertChild {
                parent: "0".into(),
                index: 2,
                html: "<li>c</li>".into()
            }]
        );
    }

    #[test]
    fn unkeyed_list_prepend_and_remove_middle() {
        check_roundtrip(&list(&["a", "b"], false), &list(&["z", "a", "b"], false));
        let p = check_roundtrip(&list(&["a", "b", "c"], false), &list(&["a", "c"], false));
        // Positional: b's text becomes c, last item removed.
        assert_eq!(
            p,
            vec![
                DomPatch::RemoveElement {
                    target: "0.2".into()
                },
                DomPatch::SetText {
                    target: "0.1".into(),
                    text: "c".into()
                },
            ]
        );
    }

    #[test]
    fn keyed_list_append_prepend_remove_middle() {
        let p = check_roundtrip(&list(&["a", "b"], true), &list(&["a", "b", "c"], true));
        assert!(matches!(&p[..], [DomPatch::InsertChild { index: 2, .. }]));

        let p = check_roundtrip(&list(&["a", "b"], true), &list(&["z", "a", "b"], true));
        assert_eq!(
            p,
            vec![DomPatch::InsertChild {
                parent: "0".into(),
                index: 0,
                html: r#"<li ts-key="z">z</li>"#.into()
            }]
        );

        let p = check_roundtrip(&list(&["a", "b", "c"], true), &list(&["a", "c"], true));
        assert_eq!(
            p,
            vec![DomPatch::RemoveElement {
                target: "0.1".into()
            }]
        );
    }

    #[test]
    fn keyed_list_reorder_moves() {
        let p = check_roundtrip(&list(&["a", "b", "c"], true), &list(&["c", "a", "b"], true));
        assert_eq!(
            p,
            vec![DomPatch::MoveChild {
                parent: "0".into(),
                from: 2,
                to: 0
            }]
        );
        check_roundtrip(
            &list(&["a", "b", "c", "d"], true),
            &list(&["d", "c", "b", "a"], true),
        );
    }

    #[test]
    fn id_is_used_as_key() {
        let p = check_roundtrip(
            &wrap(r#"<div id="x">1</div><div id="y">2</div>"#),
            &wrap(r#"<div id="y">2</div>"#),
        );
        assert_eq!(p, vec![DomPatch::RemoveElement { target: "0".into() }]);
    }

    #[test]
    fn complete_replacement_uses_inner_html() {
        let p = check_roundtrip(
            &wrap(r#"<ul><li ts-key="1">a</li><li ts-key="2">b</li></ul>"#),
            &wrap(r#"<ul><li ts-key="3">c</li></ul>"#),
        );
        assert!(matches!(&p[..], [DomPatch::SetInnerHtml { target, .. }] if target == "0"));
    }

    #[test]
    fn mixed_content_changes() {
        // Same text, element changed: recurse.
        let p = check_roundtrip(
            &wrap("<p>Hi <b>Ann</b>!</p>"),
            &wrap("<p>Hi <b>Bob</b>!</p>"),
        );
        assert_eq!(
            p,
            vec![DomPatch::SetText {
                target: "0.0".into(),
                text: "Bob".into()
            }]
        );
        // Text changed in mixed content: innerHTML of the parent.
        let p = check_roundtrip(
            &wrap("<p>Count 1 <button>+</button></p>"),
            &wrap("<p>Count 2 <button>+</button></p>"),
        );
        assert!(matches!(&p[..], [DomPatch::SetInnerHtml { target, .. }] if target == "0"));
        // Text-only becomes element content.
        check_roundtrip(
            &wrap("<div>empty</div>"),
            &wrap("<div><ul><li>x</li></ul></div>"),
        );
        check_roundtrip(
            &wrap("<div><ul><li>x</li></ul></div>"),
            &wrap("<div></div>"),
        );
    }

    #[test]
    fn tables_keep_implied_tbody_paths() {
        check_roundtrip(
            &wrap("<table><tr><td>1</td></tr></table>"),
            &wrap("<table><tr><td>1</td></tr><tr><td>2</td></tr></table>"),
        );
    }

    #[test]
    fn wire_format() {
        let patches = vec![
            DomPatch::SetText {
                target: "0".into(),
                text: "a\"b".into(),
            },
            DomPatch::InsertChild {
                parent: "".into(),
                index: 3,
                html: "<li>x</li>".into(),
            },
            DomPatch::MoveChild {
                parent: "1".into(),
                from: 4,
                to: 0,
            },
            DomPatch::RemoveElement {
                target: "0.1".into(),
            },
        ];
        assert_eq!(
            crate::types::patch_frame("c1", &patches),
            r#"["p","c1",[["t","0","a\"b"],["i","",3,"<li>x</li>"],["m","1",4,0],["x","0.1"]]]"#
        );
    }

    // ----- Ignore regions (ts-update="ignore") ------------------------------

    /// Like `check_roundtrip`, but ignore regions keep their old children:
    /// compares against `new` with each ignore region's children taken from
    /// the patched tree, and checks that no patch addresses a node inside one.
    fn check_roundtrip_ignoring(old: &str, new: &str) -> Vec<DomPatch> {
        let patches = diff(old, new);
        let mut tree = parse_root(old, "body");
        for p in &patches {
            apply(&mut tree, p);
        }
        fn strip(n: &mut VNode) {
            if let VNode::El { attrs, kids, .. } = n {
                if attrs
                    .get(UPDATE_ATTR)
                    .is_some_and(|v| v.trim().eq_ignore_ascii_case("ignore"))
                {
                    kids.clear();
                } else {
                    kids.iter_mut().for_each(strip);
                }
            }
        }
        let mut expected = parse_root(new, "body");
        strip(&mut tree);
        strip(&mut expected);
        assert_eq!(
            tree, expected,
            "patches {:#?} did not turn\n{}\ninto\n{}",
            patches, old, new
        );
        patches
    }

    #[test]
    fn ignore_region_children_are_never_patched() {
        let old = wrap(
            r#"<h1>1</h1><div id="chart" ts-update="ignore"><canvas></canvas><p>old</p></div><p>a</p>"#,
        );
        let new = wrap(
            r#"<h1>2</h1><div id="chart" ts-update="ignore"><span>server</span></div><p>b</p>"#,
        );
        let p = check_roundtrip_ignoring(&old, &new);
        assert_eq!(
            p,
            vec![
                DomPatch::SetText {
                    target: "0".into(),
                    text: "2".into()
                },
                DomPatch::SetText {
                    target: "2".into(),
                    text: "b".into()
                },
            ]
        );
    }

    #[test]
    fn ignore_region_text_content_is_not_patched() {
        let p = diff(
            &wrap(r#"<div id="w" ts-update="ignore">old</div>"#),
            &wrap(r#"<div id="w" ts-update="ignore">new</div>"#),
        );
        assert!(p.is_empty(), "{:?}", p);
        // Root-level ignore: nothing inside the component is patched.
        let p = diff(
            r#"<div data-livets-id="c1" ts-update="ignore"><p>a</p></div>"#,
            r#"<div data-livets-id="c1" ts-update="ignore"><p>b</p><p>c</p></div>"#,
        );
        assert!(p.is_empty(), "{:?}", p);
    }

    #[test]
    fn ignore_region_attributes_are_patched() {
        let p = diff(
            &wrap(r#"<div id="w" ts-update="ignore" data-n="1"><i>x</i></div>"#),
            &wrap(r#"<div id="w" ts-update="ignore" data-n="2"><b>y</b></div>"#),
        );
        assert_eq!(
            p,
            vec![DomPatch::SetAttribute {
                target: "0".into(),
                attr: "data-n".into(),
                value: "2".into()
            }]
        );
    }

    #[test]
    fn ignore_region_sibling_paths_stay_correct() {
        // Siblings before the region are inserted/removed/moved; the region
        // itself is kept, and later siblings are addressed by new index.
        let old = wrap(
            r#"<ul><li ts-key="a">a</li><li ts-key="b">b</li></ul><div id="w" ts-update="ignore"><p>1</p><p>2</p></div><section><b>x</b><i>y</i></section>"#,
        );
        let new = wrap(
            r#"<p class="note">hi</p><ul><li ts-key="b">b</li><li ts-key="c">c</li><li ts-key="a">A</li></ul><div id="w" ts-update="ignore"><p>3</p></div><section><b>z</b><i>y</i></section>"#,
        );
        let p = check_roundtrip_ignoring(&old, &new);
        assert!(p.contains(&DomPatch::InsertChild {
            parent: "".into(),
            index: 0,
            html: r#"<p class="note">hi</p>"#.into()
        }));
        assert!(p.contains(&DomPatch::SetText {
            target: "3.0".into(),
            text: "z".into()
        }));
        for patch in &p {
            let target = match patch {
                DomPatch::SetText { target, .. }
                | DomPatch::SetAttribute { target, .. }
                | DomPatch::RemoveAttribute { target, .. }
                | DomPatch::SetInnerHtml { target, .. }
                | DomPatch::ReplaceElement { target, .. }
                | DomPatch::RemoveElement { target } => target,
                DomPatch::InsertChild { parent, .. } | DomPatch::MoveChild { parent, .. } => parent,
            };
            assert!(
                target != "2" && !target.starts_with("2."),
                "patch inside ignore region: {:?}",
                patch
            );
        }

        // The region moves within a keyed list: one move, nothing inside.
        let old = wrap(
            r#"<div ts-key="x">x</div><div ts-key="w" ts-update="ignore"><p>1</p></div><div ts-key="y">y</div>"#,
        );
        let new = wrap(
            r#"<div ts-key="w" ts-update="ignore"><p>2</p></div><div ts-key="y">Y</div><div ts-key="x">x</div>"#,
        );
        let p = check_roundtrip_ignoring(&old, &new);
        assert_eq!(
            p,
            vec![
                DomPatch::MoveChild {
                    parent: "".into(),
                    from: 1,
                    to: 0
                },
                DomPatch::MoveChild {
                    parent: "".into(),
                    from: 2,
                    to: 1
                },
                DomPatch::SetText {
                    target: "1".into(),
                    text: "Y".into()
                },
            ]
        );
    }

    #[test]
    fn ignore_region_nested_inside_patched_parent() {
        let old = wrap(
            r#"<section class="a"><h2>t</h2><div id="w" ts-update="ignore"><canvas></canvas></div><p>1</p></section>"#,
        );
        let new = wrap(
            r#"<section class="b"><h2>T</h2><div id="w" ts-update="ignore"></div><p>2</p></section>"#,
        );
        let p = check_roundtrip_ignoring(&old, &new);
        assert_eq!(p.len(), 3, "{:?}", p);
    }

    #[test]
    fn toggling_ignore_replaces_the_element() {
        let plain = wrap(r#"<p>a</p><div id="w"><i>server</i></div>"#);
        let ignored = wrap(r#"<p>a</p><div id="w" ts-update="ignore"><i>server</i></div>"#);
        let p = check_roundtrip(&plain, &ignored);
        assert_eq!(
            p,
            vec![DomPatch::ReplaceElement {
                target: "1".into(),
                html: r#"<div id="w" ts-update="ignore"><i>server</i></div>"#.into()
            }]
        );
        let p = check_roundtrip(&ignored, &plain);
        assert!(matches!(&p[..], [DomPatch::ReplaceElement { target, .. }] if target == "1"));
    }

    #[test]
    fn ignore_value_is_case_and_space_insensitive_and_other_values_diff() {
        let p = diff(
            &wrap(r#"<div id="w" ts-update=" Ignore "><i>1</i></div>"#),
            &wrap(r#"<div id="w" ts-update=" Ignore "><i>2</i></div>"#),
        );
        assert!(p.is_empty());
        let p = check_roundtrip(
            &wrap(r#"<div id="w" ts-update="replace"><i>1</i></div>"#),
            &wrap(r#"<div id="w" ts-update="replace"><i>2</i></div>"#),
        );
        assert_eq!(p.len(), 1);
    }

    #[test]
    fn randomized_roundtrips_with_ignore_regions() {
        let mut rng = Rng(0x9e37_79b9_7f4a_7c15);
        for _ in 0..2000 {
            let old = wrap(&random_tree_with(&mut rng, 3, true, true));
            let new = wrap(&random_tree_with(&mut rng, 3, true, true));
            check_roundtrip_ignoring(&old, &new);
        }
    }

    // ----- Randomized round trips ----------------------------------------------

    struct Rng(u64);
    impl Rng {
        fn next(&mut self) -> u64 {
            self.0 ^= self.0 << 13;
            self.0 ^= self.0 >> 7;
            self.0 ^= self.0 << 17;
            self.0
        }
        fn below(&mut self, n: usize) -> usize {
            (self.next() % n as u64) as usize
        }
    }

    fn random_tree(rng: &mut Rng, depth: usize, keyed: bool) -> String {
        random_tree_with(rng, depth, keyed, false)
    }

    fn random_tree_with(rng: &mut Rng, depth: usize, keyed: bool, ignore: bool) -> String {
        const TAGS: [&str; 4] = ["div", "span", "p", "li"];
        const TEXTS: [&str; 5] = ["a", "b & c", "<x>", "1", ""];
        let n = rng.below(5);
        let mut s = String::new();
        for _ in 0..n {
            let tag = TAGS[rng.below(TAGS.len())];
            let mut attrs = String::new();
            if keyed && rng.below(2) == 0 {
                attrs.push_str(&format!(r#" ts-key="k{}""#, rng.below(6)));
            }
            if rng.below(3) == 0 {
                attrs.push_str(&format!(r#" class="c{}""#, rng.below(3)));
            }
            if rng.below(4) == 0 {
                attrs.push_str(" disabled");
            }
            if ignore && rng.below(4) == 0 {
                attrs.push_str(r#" ts-update="ignore""#);
            }
            let body = if depth > 0 && rng.below(2) == 0 {
                random_tree_with(rng, depth - 1, keyed, ignore)
            } else {
                TEXTS[rng.below(TEXTS.len())]
                    .replace('&', "&amp;")
                    .replace('<', "&lt;")
                    .replace('>', "&gt;")
            };
            s.push_str(&format!("<{0}{1}>{2}</{0}>", tag, attrs, body));
            if rng.below(3) == 0 {
                s.push_str("\n  ");
            }
        }
        s
    }

    #[test]
    fn randomized_roundtrips() {
        let mut rng = Rng(0x2545_f491_4f6c_dd1d);
        for _ in 0..3000 {
            let keyed = rng.below(2) == 0;
            let old = wrap(&random_tree(&mut rng, 3, keyed));
            let new = wrap(&random_tree(&mut rng, 3, keyed));
            check_roundtrip(&old, &new);
        }
    }
}
