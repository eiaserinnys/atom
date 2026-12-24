# Branch permissions

Open **Settings → Permissions** as an Admin. Admins always have access to the
whole tree. People and keys with **Whole tree** can reach every branch within
their role or key capability. **Selected branches** limits them to grants they
receive directly, through a group, or through Everyone.

A grant covers a branch and its descendants. **Read** allows browsing and
searching. **Write** also allows changes when the person's role or key supports
writing. Use **No access** on a descendant to make an exception within the same
person's, key's, group's, or Everyone's grant. An independent grant from a group
or Everyone can still give access. Select a branch to see which grant gives each
person or key access.

Deleting a grant keeps the account on Selected branches. With no applicable
grants it can reach nothing. To lift the limit, choose Whole tree and confirm.

## Give an agent key access to one branch

Open **Settings → Permissions → Create key** and set **Tree access** to
**Selected branches**. Choose **Read** unless the agent needs to make changes.
After generating the key, select it in **Permissions** and save a grant on the
branch it needs. Use **No access** for descendants you want to exclude. Check
the result with the branch inspector. Keys created from **Settings → API Keys**
or through the existing API without a tree access choice start with **Whole tree**.

## Give everyone an instructions branch

Select **Everyone**, choose the instructions branch, and save a Read grant.
Add a No access grant under Everyone for any descendant that should be excluded
from that shared grant. Check the excluded branch for independent grants in the
branch inspector. Everyone grants apply to signed-in people and keys.
