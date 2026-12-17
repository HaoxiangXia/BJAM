import { createPinia } from 'pinia'
import { createApp } from 'vue'
import App from './App.vue'
import './style.css'
import './styles/tokens.css'
import './styles/native-feel.css'

const app = createApp(App)
app.use(createPinia())
app.mount('#app')
