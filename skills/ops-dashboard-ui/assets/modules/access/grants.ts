import { setGrants } from '@/app/access';
import { me, onDirectory } from '@/app/directory';
import { grantsOf } from './roles';
import { getSecurity, onSecurity } from './store';

const sync = () => setGrants(grantsOf(getSecurity().roles, me().role));
sync();
onDirectory(sync);
onSecurity(sync);
