import {createRouter, createWebHashHistory, type RouteRecordRaw} from 'vue-router';
import SpatialWorkspace from '@/views/SpatialWorkspace.vue';

const routes: RouteRecordRaw[] = [
  {path: '/', redirect: '/home'},
  {path: '/home', name: 'home', component: SpatialWorkspace},
  {path: '/family', name: 'family', component: SpatialWorkspace},
  {path: '/chat', name: 'chat', component: SpatialWorkspace},
  {path: '/roles', name: 'roles', component: SpatialWorkspace},
  {path: '/memory', name: 'memory', component: SpatialWorkspace},
  {path: '/story', name: 'story', component: SpatialWorkspace},
  {path: '/groups', name: 'groups', component: SpatialWorkspace},
  {path: '/study', name: 'study', component: SpatialWorkspace},
  {path: '/bili', name: 'bili', component: SpatialWorkspace},
  {path: '/contacts', name: 'contacts', component: SpatialWorkspace},
  {path: '/accounts', name: 'accounts', component: SpatialWorkspace},
  {path: '/settings', name: 'settings', component: SpatialWorkspace},
  {path: '/runtime', name: 'runtime', component: SpatialWorkspace},
];

export const router = createRouter({
  history: createWebHashHistory(),
  routes,
});
