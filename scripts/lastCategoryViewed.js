/*
 * user.lastCategoryViewed
 * Returns: the most recent product category the visitor looked at, lowercased.
 * Needs:   category and product pages to pass user.categoryId (Adobe's category parameter;
 *          the first of a comma list is used), a category mbox parameter, or profile.category.
 */
try {
  var category = mbox.param('user.categoryId') || mbox.param('category') || profile.get('category') || '';
  category = String(category).split(',')[0].toLowerCase();
  if (category.trim) {
    category = category.trim();
  }
  if (category) {
    return category.substring(0, 60);
  }
} catch (e) {
  return;
}
