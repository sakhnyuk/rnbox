// Copied to App.tsx by the lab. All projects in a run get identical code and keys.
import React, {useState} from 'react';
import {NativeModules, Platform, Pressable, Text, TextInput, View} from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';

const createMMKV = LAB_FACTORY;
const files = LAB_FILES;
const nonce = 'LAB_NONCE';
const key = 'playground.mmkv.' + nonce;

async function storage(action, value) {
  const id = 'playground.async-storage.' + nonce;
  if (action === 'write') await AsyncStorage.setItem(id, value);
  if (action === 'clear') await AsyncStorage.removeItem(id);
  return AsyncStorage.getItem(id);
}

function mmkv(action, value, config) {
  const store = createMMKV(config);
  if (action === 'write') store.set(key, value);
  if (action === 'clear') store.remove(key);
  return store.getString(key);
}

async function http(url, credentials) {
  const response = await fetch(url, {credentials});
  if (response.status !== 200) throw new Error('HTTP');
  return response.text();
}

async function run(input, action) {
  const [port, author] = input.split('.');
  const host = Platform.OS === 'android' ? '10.0.2.2' : '127.0.0.1';
  const base = 'http://' + host + ':' + port + '/' + nonce;
  const value = 'v' + author;
  const probes = {asyncStorage: () => storage(action, value)};
  if (createMMKV) {
    probes.mmkv = () => mmkv(action, value, {id: 'playground'});
    probes.defaultMMKV = () => mmkv(action, value);
  }
  if (files) probes.files = () => NativeModules.InjectedProbe.labFile(action, value);
  probes.cookies = async () => {
    if (action !== 'read') await http(base + '/jar/' + (action === 'write' ? value : 'clear'), 'include');
    const result = await http(base + '/jar/read', 'include');
    return result === 'empty' ? null : result;
  };
  probes.network = () => http(base + '/cache', 'omit');
  const output = {};
  for (const name of Object.keys(probes)) {
    try {
      const result = await probes[name]();
      output[name] = result == null ? null : /^v[1-9]\d{0,8}$/.test(result) ? result : 'unexpected';
    } catch {
      output[name] = 'error';
    }
  }
  return JSON.stringify(output);
}

export default function App() {
  const [input, setInput] = useState('');
  const [result, setResult] = useState({count: 0, data: '{}'});
  async function perform(action) {
    const data = await run(input, action);
    setResult(prev => ({count: prev.count + 1, data}));
  }
  return <View style={{padding: 32}}>
    <Text testID="lab-id">{nonce}</Text>
    <TextInput testID="lab-input" value={input} onChangeText={setInput} autoCorrect={false}
      style={{height: 48}} />
    <Text testID="lab-config">{input}</Text>
    {['read', 'write', 'clear'].map(action =>
      <Pressable key={action} testID={'lab-' + action} onPress={() => perform(action)} style={{padding: 12}}>
        <Text>{action}</Text>
      </Pressable>)}
    <Text testID="lab-count">{String(result.count)}</Text>
    <Text testID="lab-result">{result.data}</Text>
  </View>;
}
